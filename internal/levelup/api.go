package levelup

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"time"
)

type Object = map[string]any

const Version = "0.3.6"

var actions = []string{"get_account_management_context", "get_device_profile_list", "create_device_profile", "send_friend_msg", "upload_friend_image", "file_transfer", "add_account", "update_account", "offline_account", "login_account", "query_login_qr", "scan_qr", "auth_qr", "get_security_verify_methods", "get_security_verify_qr", "query_security_verify_qr", "get_sms", "check_sms", "submit_identity_phone", "confirm_identity_sms", "level_task_management"}
var allowed = func() map[string]bool {
	m := map[string]bool{}
	for _, s := range actions {
		m[s] = true
	}
	return m
}()

func SupportsAction(action string) bool { return allowed[action] }

type API interface {
	Call(context.Context, string, Object) (any, error)
}
type RemoteError struct {
	Code          string
	Status        string
	RequiredLevel int64
	CurrentLevel  int64
	Uncertain     bool
}

func (e *RemoteError) Error() string { return e.Code }
func uncertain(err error) bool       { var e *RemoteError; return errors.As(err, &e) && e.Uncertain }
func Friendly(err error) string {
	id, values := errorReply(err)
	return renderReply(nil, id, values...)
}

func errorReply(err error) (string, []string) {
	var e *RemoteError
	if errors.As(err, &e) {
		switch e.Code {
		case "DEVICE_CREATE_RESULT_UNKNOWN":
			return "error_device_pending", nil
		case "TIER_CAPABILITY_FORBIDDEN":
			return "error_tier", nil
		case "QQ_LEVEL_TOO_LOW":
			if e.RequiredLevel > 0 && e.CurrentLevel >= 0 {
				return "error_level", []string{
					"当前等级", strconv.FormatInt(e.CurrentLevel, 10),
					"所需等级", strconv.FormatInt(e.RequiredLevel, 10),
				}
			}
			return "error_level_generic", nil
		case "QQ_LEVEL_UNKNOWN":
			return "error_level_unknown", nil
		case "ACCOUNT_OFFLINE":
			return "error_offline", nil
		case "AUTHORIZATION_UNAVAILABLE":
			return "error_auth", nil
		}
		if e.Status == "restricted" || e.Code == "restricted" {
			return "error_restricted", nil
		}
		if e.Uncertain {
			return "error_uncertain", nil
		}
	}
	return "error_generic", nil
}
func Obj(v any) Object { m, _ := v.(map[string]any); return m }
func Arr(v any) []any  { a, _ := v.([]any); return a }
func Str(v any) string { s, _ := v.(string); return s }
func Int(v any) int64 {
	switch n := v.(type) {
	case json.Number:
		if i, err := n.Int64(); err == nil {
			return i
		}
	case int64:
		return n
	case int:
		return int64(n)
	case float64:
		if n == float64(int64(n)) {
			return int64(n)
		}
	}
	return -1
}
func Bool(v any) bool { b, _ := v.(bool); return b }
func decode(raw []byte) (Object, error) {
	var m Object
	d := json.NewDecoder(bytes.NewReader(raw))
	d.UseNumber()
	err := d.Decode(&m)
	return m, err
}

func Call(api API, action string, params Object) (any, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	return api.Call(ctx, action, params)
}
func key(qq, pid int64) string { return fmt.Sprintf("%d:%d", qq, pid) }
