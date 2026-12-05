package levelup

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"mime"
	"net/http"
	"strings"
	"sync"
	"time"
)

// AdminWeb is mounted behind the farm plugin's authenticated managed proxy.
type AdminWeb struct {
	Engine     *Engine
	ConfigPath string
	csrf       string
	cacheMu    sync.Mutex
	cache      Directory
	cacheAt    time.Time
	cacheTry   time.Time
	loading    chan struct{}
}

func NewAdminWeb(engine *Engine, configPath string) *AdminWeb {
	var secret [32]byte
	rand.Read(secret[:])
	return &AdminWeb{Engine: engine, ConfigPath: configPath, csrf: hex.EncodeToString(secret[:])}
}

func (a *AdminWeb) write(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func (a *AdminWeb) fail(w http.ResponseWriter, status int, message string) {
	a.write(w, status, Object{"ok": false, "message": message})
}

func (a *AdminWeb) authorizeWrite(w http.ResponseWriter, r *http.Request) bool {
	if r.Method != http.MethodPost {
		a.fail(w, http.StatusMethodNotAllowed, "请使用 POST 请求")
		return false
	}
	if r.Header.Get("Sec-Fetch-Site") == "cross-site" || subtle.ConstantTimeCompare([]byte(r.Header.Get("X-CSRF-Token")), []byte(a.csrf)) != 1 {
		a.fail(w, http.StatusForbidden, "页面已失效，请刷新后重试")
		return false
	}
	return true
}

func (a *AdminWeb) body(w http.ResponseWriter, r *http.Request, v any) bool {
	mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mediaType != "application/json" {
		a.fail(w, http.StatusUnsupportedMediaType, "请求格式不正确")
		return false
	}
	limit := int64(16 << 10)
	if r.URL.Path == "/api/config" {
		limit = 512 << 10
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, limit))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(v); err != nil {
		a.fail(w, http.StatusBadRequest, "参数格式不正确")
		return false
	}
	return true
}

func (a *AdminWeb) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("Content-Security-Policy", "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'self'; base-uri 'self'; form-action 'self'")
	switch r.URL.Path {
	case "/api/session":
		if r.Method != http.MethodGet {
			a.fail(w, http.StatusMethodNotAllowed, "不支持此请求")
			return
		}
		a.write(w, http.StatusOK, Object{"csrf": a.csrf, "version": Version})
	case "/api/status":
		if r.Method != "GET" {
			a.fail(w, 405, "不支持此请求")
			return
		}
		a.write(w, 200, a.status(r.Context()))
	case "/api/reply-templates":
		if r.Method != "GET" {
			a.fail(w, 405, "不支持此请求")
			return
		}
		a.write(w, 200, Object{"templates": replyCatalog})
	case "/api/project-catalog":
		a.projectCatalog(w, r)
	case "/api/config":
		if !a.authorizeWrite(w, r) {
			return
		}
		var c Config
		if !a.body(w, r, &c) {
			return
		}
		if r.Header.Get("X-MKNT-Web-Request") == "1" && r.Header.Get("If-Match") == "" {
			a.fail(w, 428, "请刷新后再保存配置")
			return
		}
		if err := a.Engine.SaveConfigIfUnchanged(a.ConfigPath, c, r.Header.Get("If-Match")); err != nil {
			status := 400
			if errors.Is(err, ErrConfigChanged) {
				status = 409
			}
			a.fail(w, status, err.Error())
			return
		}
		saved := a.Engine.CurrentConfig()
		a.write(w, 200, Object{"ok": true, "message": "配置已保存并即时生效", "config": saved, "revision": ConfigRevision(saved)})
	case "/api/plan":
		a.plan(w, r)
	case "/api/repairs/check", "/api/repairs/resolve":
		if !a.authorizeWrite(w, r) {
			return
		}
		var body struct {
			ID string `json:"id"`
		}
		if !a.body(w, r, &body) {
			return
		}
		var err error
		if r.URL.Path == "/api/repairs/check" {
			if _, ok := a.Engine.Store.Snapshot().Repairs[body.ID]; !ok {
				a.fail(w, 404, "补挂记录不存在")
				return
			}
			err = a.Engine.ReconcileRepairs(body.ID)
		} else {
			err = a.Engine.Store.ResolveRepair(body.ID)
		}
		if err != nil {
			a.fail(w, 400, err.Error())
			return
		}
		a.write(w, 200, Object{"ok": true})
	default:
		a.fail(w, 404, "页面不存在")
	}
}

func (a *AdminWeb) projectCatalog(w http.ResponseWriter, r *http.Request) {
	if !a.authorizeWrite(w, r) {
		return
	}
	var input struct {
		QQ  int64  `json:"qq"`
		PID *int64 `json:"protocol_id"`
	}
	if !a.body(w, r, &input) {
		return
	}
	if input.QQ < 10000 || input.PID == nil || *input.PID < 0 {
		a.fail(w, 400, "请选择一个在线的 NT Pad 账号")
		return
	}
	d, err := a.Engine.dir()
	if err != nil {
		a.fail(w, 502, "暂时无法查询框架账号，可先手动添加项目映射")
		return
	}
	b, err := findConfiguredBot(d, input.QQ, "pad", input.PID)
	if err != nil || b == nil || b.Status != 1 || b.NT != 1 {
		a.fail(w, 400, "请选择一个在线的 NT Pad 账号")
		return
	}
	_, names, _, err := a.Engine.settings(b.QQ, b.PID)
	if err != nil {
		a.fail(w, 502, Friendly(err)+" 可手动添加项目映射。")
		return
	}
	a.write(w, 200, Object{"names": names})
}

func (a *AdminWeb) directorySnapshot(ctx context.Context) (Directory, time.Time, bool) {
	const cacheTTL = 3 * time.Second
	a.cacheMu.Lock()
	d, at := a.cache, a.cacheAt
	if !at.IsZero() && time.Since(at) < cacheTTL {
		a.cacheMu.Unlock()
		return d, at, false
	}
	if a.loading == nil && time.Since(a.cacheTry) >= cacheTTL {
		a.loading = make(chan struct{})
		go a.refreshDirectory(a.loading)
	}
	loading := a.loading
	a.cacheMu.Unlock()
	if !at.IsZero() || loading == nil {
		return d, at, true
	}
	// Give a fast first lookup a chance to populate the page; use cached data on later loads.
	timer := time.NewTimer(250 * time.Millisecond)
	defer timer.Stop()
	select {
	case <-loading:
	case <-timer.C:
	case <-ctx.Done():
	}
	a.cacheMu.Lock()
	defer a.cacheMu.Unlock()
	return a.cache, a.cacheAt, a.cacheAt.IsZero()
}

func (a *AdminWeb) refreshDirectory(loading chan struct{}) {
	d, err := a.Engine.dir()
	a.cacheMu.Lock()
	defer a.cacheMu.Unlock()
	if err == nil {
		a.cache, a.cacheAt = d, time.Now()
	}
	a.cacheTry = time.Now()
	a.loading = nil
	close(loading)
}

func (a *AdminWeb) status(ctx context.Context) Object {
	c := a.Engine.CurrentConfig()
	a.Engine.mu.Lock()
	flows := len(a.Engine.flows)
	a.Engine.mu.Unlock()
	d, at, stale := a.directorySnapshot(ctx)
	result := Object{
		"revision": ConfigRevision(c),
		"version":  Version, "ready": true, "config": c, "active_sessions": flows,
		"bot_state": "unconfigured", "directory_stale": stale, "note": "框架已连接",
	}
	if !at.IsZero() {
		result["directory_updated_at"] = at.UnixMilli()
		result["account_count"] = len(d.Bots)
	}
	bots := []Object{}
	for _, b := range d.Bots {
		if b.Kind == "pad" && b.NT == 1 {
			bots = append(bots, Object{"qq": b.QQ, "protocol_id": b.PID, "online": b.Status == 1})
		}
	}
	protocols := []Object{}
	for _, v := range d.Protocols {
		p := Obj(v)
		typ := strings.ToLower(Str(p["type"]))
		if Bool(p["state"]) && (typ == "pad" || typ == "linux") {
			protocols = append(protocols, Object{"id": Int(p["id"]), "type": typ, "version": Str(p["version"])})
		}
	}
	result["bots"], result["protocols"] = bots, protocols
	if c.BotQQ != 0 {
		state := "missing"
		if at.IsZero() {
			state = "unknown"
		} else if b, err := findConfiguredBot(d, c.BotQQ, "pad", c.BotProtocolID); err == nil && b != nil {
			state = "offline"
			if b.Status == 1 && b.NT == 1 {
				state = "online"
			}
		}
		result["bot_state"] = state
	}
	return result
}
