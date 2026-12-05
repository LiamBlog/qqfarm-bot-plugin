package levelup

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

type webFixture struct {
	a               *AdminWeb
	e               *Engine
	api             *fakeAPI
	server          *httptest.Server
	client          *http.Client
	csrf, dir, path string
}

func webTest(t *testing.T) *webFixture {
	t.Helper()
	e, api, dir := fixture(t)
	path := filepath.Join(dir, "config.json")
	raw, _ := json.Marshal(e.Config)
	if err := os.WriteFile(path, raw, 0600); err != nil {
		t.Fatal(err)
	}
	a := NewAdminWeb(e, path)
	server := httptest.NewServer(a)
	client := &http.Client{Timeout: 10 * time.Second}
	t.Cleanup(server.Close)
	return &webFixture{a: a, e: e, api: api, server: server, client: client, dir: dir, path: path}
}
func (w *webFixture) request(t *testing.T, path string, data any, csrf, origin string) (int, Object) {
	t.Helper()
	method := "GET"
	var body io.Reader
	if data != nil {
		method = "POST"
		raw, _ := json.Marshal(data)
		body = bytes.NewReader(raw)
	}
	r, err := http.NewRequest(method, w.server.URL+path, body)
	if err != nil {
		t.Fatal(err)
	}
	if data != nil {
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Origin", w.server.URL)
	}
	if origin != "" {
		r.Header.Set("Sec-Fetch-Site", origin)
	}
	r.Header.Set("X-CSRF-Token", csrf)
	response, err := w.client.Do(r)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	raw, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatal(err)
	}
	m, err := decode(raw)
	if err != nil {
		t.Fatal(string(raw))
	}
	return response.StatusCode, m
}
func (w *webFixture) setup(t *testing.T) {
	t.Helper()
	status, r := w.request(t, "/api/session", nil, "", "")
	if status != 200 {
		t.Fatal(status, r)
	}
	w.csrf = Str(r["csrf"])
}
func TestWebRequiresCSRFAndRejectsCrossSiteWrites(t *testing.T) {
	w := webTest(t)
	w.setup(t)
	for _, test := range []struct{ csrf, site string }{{"", ""}, {w.csrf, "cross-site"}} {
		status, _ := w.request(t, "/api/config", w.e.CurrentConfig(), test.csrf, test.site)
		if status != http.StatusForbidden {
			t.Fatalf("expected forbidden, got %d", status)
		}
	}
	if status, _ := w.request(t, "/api/unknown", nil, "", ""); status != http.StatusNotFound {
		t.Fatalf("unknown route returned %d", status)
	}
}

func TestWebSavesHotConfigAndPreservesDataDirectory(t *testing.T) {
	w := webTest(t)
	w.setup(t)
	next := w.e.CurrentConfig()
	next.QuickLogin = false
	next.SessionMinutes = 20
	next.AdminURL = "https://example.com/admin"
	next.DataDir = "/must-not-write"
	status, r := w.request(t, "/api/config", next, w.csrf, "")
	if status != 200 || !Bool(r["ok"]) {
		t.Fatal(status, r)
	}
	if w.e.CurrentConfig().QuickLogin || w.e.CurrentConfig().SessionMinutes != 20 || w.e.CurrentConfig().DataDir == "/must-not-write" {
		t.Fatal("runtime configuration not applied")
	}
	raw, _ := os.ReadFile(w.path)
	var persisted Config
	_ = json.Unmarshal(raw, &persisted)
	if persisted.QuickLogin || persisted.SessionMinutes != 20 {
		t.Fatal("config did not persist")
	}
	if count(w.api, "add_account")+count(w.api, "update_account")+count(w.api, "offline_account") != 0 {
		t.Fatal("web settings mutated native account")
	}
}
func TestWebRejectsPhoneOfflineAndCredentialURL(t *testing.T) {
	w := webTest(t)
	w.setup(t)
	w.api.accounts = append(w.api.accounts, account(other, 0, 2, 1, "phone"))
	next := w.e.CurrentConfig()
	next.BotQQ = other
	status, _ := w.request(t, "/api/config", next, w.csrf, "")
	if status != 400 || w.e.CurrentConfig().BotQQ != robot {
		t.Fatal("phone became robot")
	}
	next = w.e.CurrentConfig()
	next.AdminURL = "https://example.com/initialize?setup=secret"
	status, _ = w.request(t, "/api/config", next, w.csrf, "")
	if status != 400 {
		t.Fatal("credential URL saved")
	}
}
func TestWebBlocksRobotChangeDuringVerificationButAllowsPreferences(t *testing.T) {
	w := webTest(t)
	w.setup(t)
	w.api.accounts = append(w.api.accounts, account(other, 1, 2, 1, "pad"))
	w.e.setFlow(user, w.e.newSession("pad", "password", 1))
	next := w.e.CurrentConfig()
	next.BotQQ = other
	status, _ := w.request(t, "/api/config", next, w.csrf, "")
	if status != 400 {
		t.Fatal("robot changed during verification")
	}
	next = w.e.CurrentConfig()
	next.QuickLogin = false
	status, _ = w.request(t, "/api/config", next, w.csrf, "")
	if status != 200 {
		t.Fatal("preference change blocked")
	}
}
func TestWebConfigAndQQReadsAreRaceSafe(t *testing.T) {
	w := webTest(t)
	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			for j := 0; j < 4; j++ {
				if i%2 == 0 {
					c := w.e.CurrentConfig()
					c.QuickLogin = j%2 == 0
					if err := w.e.SaveConfig(w.path, c); err != nil {
						t.Error(err)
					}
				} else {
					w.e.Handle(event(user, int64(100+i*10+j), "等级菜单"))
					_ = w.e.CurrentConfig()
				}
			}
		}(i)
	}
	wg.Wait()
}
func TestAdminConfiguredProtocolZeroIsPreserved(t *testing.T) {
	w := webTest(t)
	zero := int64(0)
	b := account(other, 0, 3, 1, "pad")
	w.api.accounts = append(w.api.accounts, b)
	d, _ := w.e.dir()
	bot, err := findConfiguredBot(d, other, "pad", &zero)
	if err != nil || bot == nil || bot.PID != 0 {
		t.Fatal("protocol zero lost")
	}
}

func TestWebTemplateCatalogUsesOfficialStatus(t *testing.T) {
	w := webTest(t)
	input := Object{"qq": robot, "protocol_id": 1}
	w.setup(t)
	if status, r := w.request(t, "/api/reply-templates", nil, "", ""); status != 200 ||
		len(Arr(r["templates"])) != len(replyCatalog) {
		t.Fatal("unexpected reply catalog", status)
	}
	if status, _ := w.request(t, "/api/project-catalog", input, "", ""); status != 403 {
		t.Fatal("project catalog accepted missing CSRF", status)
	}
	w.api.accounts = append(w.api.accounts, account(user, 1, 2, 0, "pad"), account(other, 0, 3, 1, "phone"))
	for _, invalid := range []Object{{"qq": robot}, {"qq": user, "protocol_id": 1}, {"qq": other, "protocol_id": 0}} {
		if status, _ := w.request(t, "/api/project-catalog", invalid, w.csrf, ""); status != 400 {
			t.Fatal("invalid catalog account accepted", status)
		}
	}
	if count(w.api, "level_task_management") != 0 {
		t.Fatal("invalid catalog requests reached the task API")
	}
	before, err := os.ReadFile(w.path)
	if err != nil {
		t.Fatal(err)
	}
	status, r := w.request(t, "/api/project-catalog", input, w.csrf, "")
	call := last(w.api, "level_task_management")
	if status != 200 || !includes(stringsList(r["names"]), "电脑QQ在线") || count(w.api, "level_task_management") != 1 ||
		len(call) != 3 || Int(call["self_id"]) != robot || Int(call["protocol_id"]) != 1 || Str(call["operation"]) != "status" {
		t.Fatalf("unexpected catalog response %d or API call %v", status, call)
	}
	after, err := os.ReadFile(w.path)
	if err != nil || !bytes.Equal(before, after) {
		t.Fatal("project catalog modified the config")
	}
}

func TestWebSavesTemplatesAndRetainsThemForOlderClients(t *testing.T) {
	w := webTest(t)
	w.setup(t)
	legacy := w.e.CurrentConfig()
	config := legacy
	config.TaskAliases = map[string]string{"去日签卡打一次卡": "日签打卡"}
	config.ReplyTemplates = make(map[string]string)
	// A fully edited catalog can exceed the default JSON body limit.
	for _, entry := range replyCatalog {
		config.ReplyTemplates[entry.ID] = entry.Default + "\n" + strings.Repeat("示例", 80)
	}
	if status, _ := w.request(t, "/api/config", config, w.csrf, ""); status != 200 {
		t.Fatal("the full catalog could not be saved", status)
	}
	legacy.QuickLogin = false
	if status, _ := w.request(t, "/api/config", legacy, w.csrf, ""); status != 200 {
		t.Fatal("older client could not save config", status)
	}
	current := w.e.CurrentConfig()
	if current.QuickLogin || current.TaskAliases["去日签卡打一次卡"] != "日签打卡" ||
		current.ReplyTemplates["menu"] != config.ReplyTemplates["menu"] {
		t.Fatal("saving an older config lost the installed templates")
	}
	w.e.Handle(event(user, 1, "等级菜单"))
	if got := message(w.api); !strings.Contains(got, "开始登录") || !strings.Contains(got, "示例示例") {
		t.Fatalf("saved template not used in running engine: %q", got)
	}
	config.ReplyTemplates = map[string]string{"menu": "没有指令的菜单"}
	if status, _ := w.request(t, "/api/config", config, w.csrf, ""); status != 400 {
		t.Fatal("invalid menu was saved", status)
	}
	current = w.e.CurrentConfig()
	if current.ReplyTemplates["menu"] == config.ReplyTemplates["menu"] {
		t.Fatal("invalid template replaced the saved menu")
	}
	clear := Object{"bot_qq": robot, "session_minutes": 15, "task_aliases": Object{}, "reply_templates": Object{}}
	if status, _ := w.request(t, "/api/config", clear, w.csrf, ""); status != 200 {
		t.Fatal("could not clear overrides", status)
	}
	raw, err := os.ReadFile(w.path)
	var persisted Config
	if err != nil || json.Unmarshal(raw, &persisted) != nil || len(persisted.ReplyTemplates) != 0 || len(persisted.TaskAliases) != 0 {
		t.Fatal("default templates were not restored in persistent config")
	}
}

func TestWebStatusServesCachedAccountsDuringSlowRefresh(t *testing.T) {
	w := webTest(t)
	status, initial := w.request(t, "/api/status", nil, "", "")
	if status != 200 || Bool(initial["directory_stale"]) || len(Arr(initial["bots"])) != 1 {
		t.Fatal(initial)
	}
	blocked := make(chan struct{})
	w.api.mu.Lock()
	w.api.directoryWait = blocked
	w.api.mu.Unlock()
	w.a.cacheMu.Lock()
	w.a.cacheAt = time.Now().Add(-10 * time.Second)
	w.a.cacheTry = w.a.cacheAt
	w.a.cacheMu.Unlock()

	defer func() {
		close(blocked)
		w.a.cacheMu.Lock()
		done := w.a.loading
		w.a.cacheMu.Unlock()
		if done != nil {
			<-done
		}
	}()
	start := time.Now()
	status, cached := w.request(t, "/api/status", nil, "", "")
	if status != 200 || !Bool(cached["directory_stale"]) || len(Arr(cached["bots"])) != 1 || time.Since(start) > time.Second {
		t.Fatal(cached)
	}
}
