package machines

import (
	"context"
	"errors"
	"fmt"

	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/push"
	"github.com/open-nerve/nerveagents/server/internal/store"
)

// removal is one run of Remove, which whoever asks for the same machine while it
// goes on shares.
type removal struct {
	done      chan struct{} // closed when err is set
	err       error
	followers int // calls that wait for the run
}

// Remove deletes the machine with all that the server has of it. Nothing on the
// machine itself is touched. It takes two steps, as deleting a long history can
// take longer than any limit, and must not leave the credential valid: first the
// credential ends and the connection is closed, then the data goes. If the
// second step fails, the machine stays in the list, where it can only be removed
// again. Once it has begun, it does not stop when the client goes away, see
// store.TxToEnd.
//
// While a machine is being removed, further calls for it wait for that run and
// return its result; they hold no connection, and may give up without stopping
// it.
func (s *Service) Remove(ctx context.Context, id string) error {
	if !ids.Valid(id) {
		return notFound()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	s.removing.Lock()
	if run := s.removals[id]; run != nil {
		run.followers++
		s.removing.Unlock()
		select {
		case <-run.done:
			return run.err
		case <-ctx.Done():
			s.removing.Lock()
			defer s.removing.Unlock()
			run.followers--
			return ctx.Err()
		}
	}
	// The error stays if the run panics.
	run := &removal{done: make(chan struct{}), err: errors.New("the removal did not end")}
	s.removals[id] = run
	s.removing.Unlock()
	defer func() {
		s.removing.Lock()
		defer s.removing.Unlock()
		delete(s.removals, id)
		close(run.done)
	}()

	// Others depend on this run too, so it is not for this caller to stop.
	ctx = context.WithoutCancel(ctx)
	err := s.revoke(ctx, id)
	if err == nil {
		err = s.delete(ctx, id)
	}
	run.err = err // not before the second step has ended, which could panic too
	return err
}

// revoke makes the credential of the machine useless and has its connection
// closed.
func (s *Service) revoke(ctx context.Context, id string) error {
	found := false
	err := s.store.TxToEnd(ctx, s.timeout, func(ctx context.Context, tx *store.Tx) error {
		n, err := tx.RevokeMachineCredential(ctx, id)
		if err != nil {
			return fmt.Errorf("revoke the credential of the machine: %w", err)
		}
		if n == 0 {
			return notFound()
		}
		found = true
		return nil
	})
	// Also if the commit failed, as its outcome is unknown then: a machine whose
	// credential is still valid just connects again.
	if found {
		for _, fn := range s.onRemoved {
			fn(id)
		}
	}
	return err
}

func (s *Service) delete(ctx context.Context, id string) error {
	err := s.store.TxToEnd(ctx, s.deleteTimeout, func(ctx context.Context, tx *store.Tx) error {
		n, err := tx.DeleteMachine(ctx, id)
		if err != nil {
			return fmt.Errorf("delete the machine: %w", err)
		}
		if n == 0 {
			return nil // another removal was faster, and tells the pages
		}
		tx.AfterCommit(func() {
			// Behind any announcement that has read the machine before it was
			// gone, so that no page gets it back.
			s.announcing.Lock()
			defer s.announcing.Unlock()
			s.publishRemoval(id)
		})
		return nil
	})
	if err != nil {
		// The pages learn what is true now: the machine is still there, offline,
		// or the commit that reported an error was carried out after all.
		if _, lookErr := s.publishCurrent(ctx, id, true); lookErr != nil {
			logNotAnnounced(id, lookErr)
		}
	}
	return err
}

// publishRemoval must be called with announcing locked.
func (s *Service) publishRemoval(id string) {
	s.store.Publish(push.Event{Message: protocol.MachineRemovedPush{
		Type: protocol.MachineRemovedPushTypeMachineRemoved, MachineID: id,
	}})
}

// OnRemoved has fn called with the id of each machine that has been removed, so
// that its connection can be closed. It is not safe to call OnRemoved once
// requests are being served.
func (s *Service) OnRemoved(fn func(machineID string)) {
	s.onRemoved = append(s.onRemoved, fn)
}
