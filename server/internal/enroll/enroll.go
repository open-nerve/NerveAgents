// Package enroll lets new machines in. The page shows a code that works once and
// for a short time, inside the command that installs the edge program; the edge
// program trades it for the credential of its machine. Only the hash of a code
// is stored.
package enroll

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/logsafe"
	"github.com/open-nerve/nerveagents/server/internal/machines"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/store"
)

const (
	codeLifetime = 10 * time.Minute
	listed       = 24 * time.Hour // how long a code is shown, and kept
)

// Service is the codes for enrolment.
type Service struct {
	store     *store.Store
	publicURL string
	now       func() time.Time
	machines  *machines.Service
	timeout   time.Duration // how long a change may take

	refused logsafe.Limit // for the codes that do not work, which anybody can try
}

// New returns a Service for the server that machines reach at publicURL, a valid
// NA_PUBLIC_URL without a trailing slash.
func New(st *store.Store, publicURL string, now func() time.Time, machines *machines.Service) *Service {
	return &Service{store: st, publicURL: publicURL, now: now, machines: machines, timeout: 10 * time.Second}
}

// Create makes a new code. Its text is only in the answer.
func (s *Service) Create(ctx context.Context) (protocol.CreatedEnrollCode, error) {
	code, hash := ids.Secret()
	id, now := ids.New(), s.now()
	expiresAt := now.Add(codeLifetime)
	ctx, cancel := context.WithTimeout(ctx, s.timeout)
	defer cancel()
	err := s.store.Tx(ctx, func(tx *store.Tx) error {
		if err := tx.DeleteOldEnrollCodes(ctx, now.Add(-listed)); err != nil {
			return fmt.Errorf("remove old codes: %w", err)
		}
		err := tx.CreateEnrollCode(ctx, dbgen.CreateEnrollCodeParams{ID: id, CodeHash: hash, CreatedAt: now, ExpiresAt: expiresAt})
		if err != nil {
			return fmt.Errorf("store the code: %w", err)
		}
		tx.AfterCommit(func() { slog.Info("an enrolment code has been made", "enroll_code", id) })
		return nil
	})
	if err != nil {
		return protocol.CreatedEnrollCode{}, err
	}
	return protocol.CreatedEnrollCode{
		ID: id, Code: code, ExpiresAt: protocol.Timestamp(protocol.FormatTime(expiresAt)), InstallCommand: s.installCommand(code),
	}, nil
}

// installCommand is what the user runs on the new machine. Nothing in it needs
// escaping inside single quotes: see what a public URL and a secret consist of.
// A code may begin with "-", so it is joined to its option with "=".
func (s *Service) installCommand(code string) string {
	// A shell pipeline can report success after a failed or partial download.
	// Ignore curl configuration and accept exactly one complete HTTPS response.
	return fmt.Sprintf(`(f=$(mktemp) || exit 1; trap 'rm -f -- "$f"' EXIT; `+
		`r=$(curl -qfsS --proto '=https' --max-time 60 --max-filesize 1048576 -w '%%{http_code}' -o "$f" '%[1]s/edge/install.sh') && `+
		`[ "$r" = 200 ] && [ -s "$f" ] || { echo 'Cannot download the installer. Check the HTTPS address.' >&2; exit 1; }; `+
		`sh -s -- --server='%[1]s' --code='%[2]s' <"$f")`, s.publicURL, code)
}

// List returns the codes of the last 24 hours, the newest first.
func (s *Service) List(ctx context.Context) (protocol.EnrollCodeList, error) {
	now := s.now()
	rows, err := s.store.Read().ListEnrollCodes(ctx, now.Add(-listed))
	if err != nil {
		return protocol.EnrollCodeList{}, fmt.Errorf("list the codes: %w", err)
	}
	list := protocol.EnrollCodeList{Items: make([]protocol.EnrollCode, 0, len(rows))}
	for _, row := range rows {
		list.Items = append(list.Items, protocol.EnrollCode{
			ID: row.ID, Status: statusOf(row, now),
			CreatedAt: protocol.Timestamp(protocol.FormatTime(row.CreatedAt)),
			ExpiresAt: protocol.Timestamp(protocol.FormatTime(row.ExpiresAt)),
		})
	}
	return list, nil
}

// Revoke ends a code that could still be used. Otherwise the error says why
// there is nothing to end.
func (s *Service) Revoke(ctx context.Context, id string) error {
	if !ids.Valid(id) {
		return refusal(protocol.ErrorCodeEnrollCodeInvalid)
	}
	now := s.now()
	ctx, cancel := context.WithTimeout(ctx, s.timeout)
	defer cancel()
	// Outside a transaction, nobody would find out what has become of it if the answer of
	// the database got lost.
	return s.store.Tx(ctx, func(tx *store.Tx) error {
		n, err := tx.RevokeEnrollCode(ctx, dbgen.RevokeEnrollCodeParams{ID: id, Now: now})
		if err != nil {
			return fmt.Errorf("revoke the code: %w", err)
		}
		if n > 0 {
			tx.AfterCommit(func() { slog.Info("an enrolment code has been revoked", "enroll_code", id) })
			return nil
		}
		row, err := tx.GetEnrollCode(ctx, id)
		return whyNot(row, err, now)
	})
}

// Redeem makes a machine for whoever has a code that can still be used, and
// returns its credential. Of several requests with the same code one succeeds.
// The request comes from a machine that is not trusted yet.
func (s *Service) Redeem(ctx context.Context, req protocol.EnrollRequest) (protocol.EnrollResponse, error) {
	response, err := s.redeem(ctx, req)
	var refused *apierr.Error
	if errors.As(err, &refused) {
		if skipped, ok := s.refused.Allow(); ok {
			// The code of the error only: all else is secret, or text from outside.
			slog.Info("a machine could not enrol", "error", refused.Code, "not_logged", skipped)
		}
	}
	return response, err
}

func (s *Service) redeem(ctx context.Context, req protocol.EnrollRequest) (protocol.EnrollResponse, error) {
	hash, now := ids.Hash(req.Code), s.now()
	ctx, cancel := context.WithTimeout(ctx, s.timeout)
	defer cancel()
	var response protocol.EnrollResponse
	err := s.store.Tx(ctx, func(tx *store.Tx) error {
		id, err := tx.UseEnrollCode(ctx, dbgen.UseEnrollCodeParams{CodeHash: hash, Now: now})
		if errors.Is(err, pgx.ErrNoRows) {
			row, err := tx.FindEnrollCode(ctx, hash)
			return whyNot(row, err, now)
		}
		if err != nil {
			return fmt.Errorf("use the code: %w", err)
		}
		response.MachineID, response.Credential, err = s.machines.Add(ctx, tx, protocol.MachineOS{
			Hostname: req.Hostname, Platform: req.Platform, Arch: req.Arch,
		})
		tx.AfterCommit(func() { slog.Info("an enrolment code has been used", "enroll_code", id, "machine", response.MachineID) })
		return err
	})
	if err != nil {
		return protocol.EnrollResponse{}, err
	}
	return response, nil
}

// statusOf says what has become of a code. A code that was used stays used,
// also after it has expired.
func statusOf(code dbgen.EnrollCode, now time.Time) protocol.EnrollCodeStatus {
	switch {
	case code.UsedAt != nil:
		return protocol.EnrollCodeStatusUsed
	case code.RevokedAt != nil:
		return protocol.EnrollCodeStatusRevoked
	case !code.ExpiresAt.After(now):
		return protocol.EnrollCodeStatusExpired
	}
	return protocol.EnrollCodeStatusUnused
}

// whyNot is the error for a code that could not be used or revoked, given what
// looking for it has returned.
func whyNot(code dbgen.EnrollCode, err error, now time.Time) error {
	if errors.Is(err, pgx.ErrNoRows) {
		return refusal(protocol.ErrorCodeEnrollCodeInvalid)
	}
	if err != nil {
		return fmt.Errorf("look for the code: %w", err)
	}
	switch statusOf(code, now) {
	case protocol.EnrollCodeStatusUsed:
		return refusal(protocol.ErrorCodeEnrollCodeUsed)
	case protocol.EnrollCodeStatusRevoked:
		return refusal(protocol.ErrorCodeEnrollCodeRevoked)
	case protocol.EnrollCodeStatusExpired:
		return refusal(protocol.ErrorCodeEnrollCodeExpired)
	}
	// Not to be reached: none of the three is ever taken back.
	return errors.New("a code that can be used was not")
}

func refusal(code protocol.ErrorCode) error {
	messages := map[protocol.ErrorCode]string{
		protocol.ErrorCodeEnrollCodeInvalid: "there is no such enrolment code",
		protocol.ErrorCodeEnrollCodeUsed:    "the enrolment code has been used",
		protocol.ErrorCodeEnrollCodeRevoked: "the enrolment code has been revoked",
		protocol.ErrorCodeEnrollCodeExpired: "the enrolment code has expired",
	}
	return apierr.New(code, messages[code])
}
