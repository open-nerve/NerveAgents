package auth

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"net/http"
	"strings"
	"time"

	"github.com/open-nerve/nerveagents/server/internal/ids"
)

const (
	deviceCookieName = "nerveagents_device"
	deviceLifetime   = 365 * 24 * time.Hour
)

// Whoever has signed in gets a second cookie, which stays when they sign out.
// Wrong passwords from such a browser count for the browser instead of its
// address, so that strangers who keep the addresses locked do not lock out the
// owner. It gives no other right: the password is needed all the same.
//
// The cookie is an id and a code that only the server can compute. The key of
// the code is the stored hash of the password, so nothing has to be stored for
// it, and a new password makes all such cookies worthless.

// deviceValue returns the content of the cookie for the browser with this id.
func deviceValue(id, passwordHash string) string {
	mac := hmac.New(sha256.New, []byte(passwordHash))
	mac.Write([]byte("nerveagents_device:" + id)) // what the code is for, so that it is of no use elsewhere
	return id + "." + base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

// deviceOf returns the id of the browser, or "" if it has no valid cookie. It can
// have several of the name, as another server on the same host may use it too.
func deviceOf(r *http.Request, passwordHash string) string {
	for _, cookie := range r.CookiesNamed(deviceCookieName) {
		id, _, _ := strings.Cut(cookie.Value, ".")
		// The id is compared as well, and in constant time like the code.
		if ids.Valid(id) && hmac.Equal([]byte(cookie.Value), []byte(deviceValue(id, passwordHash))) {
			return id
		}
	}
	return ""
}

// newDevice makes the browser a known one from now on.
func (s *Service) newDevice(w http.ResponseWriter, passwordHash string) {
	s.setCookie(w, deviceCookieName, deviceValue(ids.New(), passwordHash), deviceLifetime)
}
