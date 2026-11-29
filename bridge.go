package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const sessionCookie = "farm_admin_session"

type Bot struct {
	SelfID      int64  `json:"self_id"`
	Nickname    string `json:"nickname"`
	Online      bool   `json:"online"`
	Platform    string `json:"-"`
	ProtocolID  int64  `json:"-"`
	ProtoVer    string `json:"-"`
	Level       *int64 `json:"level"`
	FriendCount *int64 `json:"friend_count"`
	GroupCount  *int64 `json:"group_count"`
	ExtraInfo   string `json:"extra_info"`

	Protocol struct {
		ID       int64  `json:"id"`
		Platform string `json:"platform"`
		Version  string `json:"version"`
	} `json:"protocol"`
}

func (b *Bot) normalize() {
	b.Platform = b.Protocol.Platform
	b.ProtocolID = b.Protocol.ID
	b.ProtoVer = b.Protocol.Version
}

func (b Bot) isAndroid() bool {
	return strings.Contains(strings.ToLower(b.Platform), "android")
}

type panelCircuit struct {
	Failures      int
	OpenedUntil   int64
	LastError     string
	LastSuccess   int64
	LastFailure   int64
	LastLatency   int64
	ProbeInFlight bool
	ProbeID       uint64
}

type Activity struct {
	Time       int64  `json:"time"`
	Type       string `json:"type"`
	Message    string `json:"message"`
	Detail     string `json:"detail,omitempty"`
	OK         *bool  `json:"ok,omitempty"`
	SelfID     string `json:"self_id,omitempty"`
	ProtocolID int64  `json:"protocol_id"`
	Panel      string `json:"panel,omitempty"`
	PanelURL   string `json:"panel_url,omitempty"`
	Outcome    string `json:"outcome,omitempty"`
}

type Bridge struct {
	ops            *Operations
	activitySaveMu sync.Mutex
	cfg            *Config
	ipc            *IPC
	dataDir        string
	client         *http.Client

	mu                  sync.Mutex
	stateMu             sync.Mutex
	tokens              map[int]string
	activity            []Activity
	pushTimes           map[string]int64
	lastAutoPush        map[string]int64
	onlineEventInFlight map[string]bool
	panelState          map[string]bool

	loginMu     sync.Mutex
	loginFail   map[int]loginFailure
	authBlocked map[int]string

	panelWarn map[string]string

	timerMu   sync.Mutex
	stopChans []chan struct{}

	nextMu        sync.Mutex
	nextRefreshAt int64
	nextStaleAt   int64
	nextRepairAt  int64
	repairing     atomic.Bool

	pushingMu sync.Mutex
	pushing   map[string]bool
	retrying  map[string]bool
	retryInfo map[string]map[string]any

	alertMu    sync.Mutex
	panelFails map[string]int
	alertOn    map[string]bool

	circuitMu sync.Mutex
	circuits  map[string]panelCircuit
}

func newBridge(cfg *Config, ipc *IPC, dataDir string) *Bridge {
	jar, _ := cookiejar.New(nil)
	b := &Bridge{
		cfg:                 cfg,
		ipc:                 ipc,
		dataDir:             dataDir,
		client:              &http.Client{Timeout: 8 * time.Second, Jar: jar},
		tokens:              map[int]string{},
		pushTimes:           map[string]int64{},
		lastAutoPush:        map[string]int64{},
		onlineEventInFlight: map[string]bool{},
		panelState:          map[string]bool{},
		loginFail:           map[int]loginFailure{},
		authBlocked:         map[int]string{},
		panelWarn:           map[string]string{},
		pushing:             map[string]bool{},
		retrying:            map[string]bool{},
		retryInfo:           map[string]map[string]any{},
		panelFails:          map[string]int{},
		alertOn:             map[string]bool{},
	}
	b.loadState()
	b.ops = newOperations(b)
	return b
}

/* ---------- 持久化 ---------- */

func (b *Bridge) loadState() {
	if b.dataDir == "" {
		return
	}
	tokenPath := filepath.Join(b.dataDir, "farm-tokens.json")
	if raw, err := os.ReadFile(tokenPath); err == nil {
		tightenPrivateFile(tokenPath)
		var d struct {
			Tokens map[string]string `json:"tokens"`
		}
		if json.Unmarshal(raw, &d) == nil {
			for k, v := range d.Tokens {
				if i, err := strconv.Atoi(k); err == nil {
					b.tokens[i] = v
				}
			}
		}
	}
	activityPath := filepath.Join(b.dataDir, "activity.json")
	if raw, err := os.ReadFile(activityPath); err == nil {
		tightenPrivateFile(activityPath)
		var d struct {
			Activity  []Activity       `json:"activity"`
			PushTimes map[string]int64 `json:"pushTimes"`
		}
		if json.Unmarshal(raw, &d) == nil {
			if len(d.Activity) > historyCapacity {
				d.Activity = d.Activity[:historyCapacity]
			}
			b.activity = d.Activity
			if d.PushTimes != nil {
				b.pushTimes = d.PushTimes
			}
		}
	}
}

func (b *Bridge) saveTokens() {
	if b.dataDir == "" {
		return
	}
	b.mu.Lock()
	tokens := map[string]string{}
	for k, v := range b.tokens {
		tokens[strconv.Itoa(k)] = v
	}
	b.mu.Unlock()
	data, _ := json.MarshalIndent(map[string]any{"tokens": tokens}, "", "  ")
	_ = writePrivateFile(filepath.Join(b.dataDir, "farm-tokens.json"), append(data, '\n'))
}

func (b *Bridge) saveActivity() {
	b.activitySaveMu.Lock()
	defer b.activitySaveMu.Unlock()
	if b.dataDir == "" {
		return
	}
	b.mu.Lock()
	times := map[string]int64{}
	for k, v := range b.pushTimes {
		times[k] = v
	}
	payload := struct {
		Activity  []Activity       `json:"activity"`
		PushTimes map[string]int64 `json:"pushTimes"`
	}{append([]Activity(nil), b.activity...), times}
	b.mu.Unlock()
	data, _ := json.MarshalIndent(payload, "", "  ")
	_ = writePrivateFile(filepath.Join(b.dataDir, "activity.json"), append(data, '\n'))
}

func (b *Bridge) clearTokens() {
	b.loginMu.Lock()
	defer b.loginMu.Unlock()
	b.mu.Lock()
	b.tokens = map[int]string{}
	b.mu.Unlock()
	b.loginFail = map[int]loginFailure{}
	b.authBlocked = map[int]string{}
	if b.dataDir != "" {
		_ = os.Remove(filepath.Join(b.dataDir, "farm-tokens.json"))
	}
}

func (b *Bridge) LogActivity(kind, message, detail string, ok *bool) {
	b.appendActivity(Activity{Time: time.Now().UnixMilli(), Type: kind, Message: message, Detail: detail, OK: ok})
}

func (b *Bridge) ClearActivity() {
	b.mu.Lock()
	b.activity = nil
	b.mu.Unlock()
	b.saveActivity()
	logf("动态流已清空")
}

func (b *Bridge) History(limit int) []Activity {
	b.mu.Lock()
	defer b.mu.Unlock()
	if limit > len(b.activity) {
		limit = len(b.activity)
	}
	return append([]Activity(nil), b.activity[:limit]...)
}

func (b *Bridge) PushTime(selfID int64) (int64, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	ts, ok := b.pushTimes[strconv.FormatInt(selfID, 10)]
	return ts, ok
}

/* ---------- 面板访问 ---------- */

func (b *Bridge) Panels() []Panel {
	return normalizePanels(b.cfg.Get().Panels)
}

func (b *Bridge) activeIndex(panels []Panel) int {
	i := b.cfg.Get().ActivePanel
	if i < 0 {
		i = 0
	}
	if i >= len(panels) {
		i = len(panels) - 1
	}
	if i < 0 {
		i = 0
	}
	return i
}

const loginRetryCooldown = 60 * time.Second

type loginFailure struct {
	until time.Time
	msg   string
}

// authError 表示面板明确拒绝了登录凭据；继续自动重试可能触发面板锁定。
type authError struct{ msg string }

func (e authError) Error() string { return e.msg }

func isAuthError(err error) bool {
	var target authError
	return errors.As(err, &target)
}

func (b *Bridge) setPanelWarning(baseURL, msg string) {
	b.stateMu.Lock()
	defer b.stateMu.Unlock()
	if msg == "" {
		delete(b.panelWarn, baseURL)
		return
	}
	b.panelWarn[baseURL] = msg
}

func (b *Bridge) panelWarning(baseURL string) string {
	b.stateMu.Lock()
	defer b.stateMu.Unlock()
	return b.panelWarn[baseURL]
}

func (b *Bridge) authBlockedMessage(index int) string {
	b.loginMu.Lock()
	defer b.loginMu.Unlock()
	return b.authBlocked[index]
}

// login 串行登录：并发推送只登录一次；失败后 60 秒内复用错误，避免连续失败触发 404 面板 5 次锁定。
func (b *Bridge) login(index int) (string, error) {
	b.loginMu.Lock()
	defer b.loginMu.Unlock()

	b.mu.Lock()
	if token := b.tokens[index]; token != "" {
		b.mu.Unlock()
		return token, nil
	}
	b.mu.Unlock()
	if msg := b.authBlocked[index]; msg != "" {
		return "", errors.New(msg + "（自动推送已暂停，修复后点「测试」恢复）")
	}
	if fail, ok := b.loginFail[index]; ok && time.Now().Before(fail.until) {
		return "", errors.New(fail.msg)
	}

	panels := b.Panels()
	if index < 0 || index >= len(panels) {
		return "", errors.New("面板不存在")
	}
	token, err := b.loginPanel(panels[index])
	if err != nil {
		b.loginFail[index] = loginFailure{until: time.Now().Add(loginRetryCooldown), msg: err.Error()}
		if isAuthError(err) {
			b.authBlocked[index] = err.Error()
		}
		return "", err
	}
	delete(b.loginFail, index)
	delete(b.authBlocked, index)
	b.mu.Lock()
	b.tokens[index] = token
	b.mu.Unlock()
	b.saveTokens()
	return token, nil
}

func (b *Bridge) loginPanel(panel Panel) (string, error) {
	// 404 面板「我的 Token」本身就是 x-admin-token，无需再走 /api/login。
	if panel.isToken() {
		if panel.Token == "" {
			return "", authError{fmt.Sprintf("面板「%s」未配置 Token，请在面板左下角复制「我的 Token」后粘贴", panel.Label)}
		}
		return panel.Token, nil
	}
	if panel.isAdmin() {
		return b.loginAdmin(panel)
	}
	return b.loginCode(panel)
}

// loginCode 旧版 qq-farm-bot：访问 Code 换 farm_admin_session Cookie。
func (b *Bridge) loginCode(panel Panel) (string, error) {
	if panel.AccessCode == "" {
		return "", fmt.Errorf("面板「%s」未配置访问 Code", panel.Label)
	}
	payload, _ := json.Marshal(map[string]string{"code": panel.AccessCode})
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, panel.BaseURL+"/api/login", bytes.NewReader(payload))
	req.Header.Set("Content-Type", "application/json")
	res, err := b.client.Do(req)
	if err != nil {
		return "", fmt.Errorf("面板「%s」请求失败：%v", panel.Label, err)
	}
	defer res.Body.Close()
	var body struct {
		OK            bool   `json:"ok"`
		Error         string `json:"error"`
		SetupRequired bool   `json:"setupRequired"`
	}
	_ = json.NewDecoder(res.Body).Decode(&body)
	if res.StatusCode == http.StatusConflict || body.SetupRequired {
		return "", authError{fmt.Sprintf("面板「%s」尚未设置访问 Code，请先在该面板完成首次设置", panel.Label)}
	}
	token := ""
	for _, c := range res.Cookies() {
		if c.Name == sessionCookie {
			token = c.Value
			break
		}
	}
	if res.StatusCode/100 != 2 || !body.OK || token == "" {
		reason := body.Error
		if reason == "" {
			reason = fmt.Sprintf("HTTP %d", res.StatusCode)
		}
		msg := fmt.Sprintf("面板「%s」登录失败：%s", panel.Label, reason)
		if res.StatusCode >= 400 && res.StatusCode < 500 && res.StatusCode != http.StatusRequestTimeout {
			return "", authError{msg}
		}
		return "", errors.New(msg)
	}
	b.setPanelWarning(panel.BaseURL, "")
	return token, nil
}

// loginAdmin qq-farm-bot-404：管理员用户名 + 密码换 x-admin-token（令牌在响应体内）。
func (b *Bridge) loginAdmin(panel Panel) (string, error) {
	if panel.Password == "" {
		return "", fmt.Errorf("面板「%s」未配置管理员密码", panel.Label)
	}
	payload, _ := json.Marshal(map[string]string{"username": panel.Username, "password": panel.Password})
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, panel.BaseURL+"/api/login", bytes.NewReader(payload))
	req.Header.Set("Content-Type", "application/json")
	res, err := b.client.Do(req)
	if err != nil {
		return "", fmt.Errorf("面板「%s」请求失败：%v", panel.Label, err)
	}
	defer res.Body.Close()
	var body struct {
		OK    bool   `json:"ok"`
		Error string `json:"error"`
		Data  struct {
			Token              string `json:"token"`
			MustChangePassword bool   `json:"mustChangePassword"`
		} `json:"data"`
	}
	_ = json.NewDecoder(res.Body).Decode(&body)
	if res.StatusCode == http.StatusLocked {
		return "", authError{fmt.Sprintf("面板「%s」管理员登录已锁定，请稍后重试或直接在该面板修改密码", panel.Label)}
	}
	if res.StatusCode == http.StatusTooManyRequests {
		return "", authError{fmt.Sprintf("面板「%s」登录请求过于频繁，请稍后重试", panel.Label)}
	}
	if res.StatusCode/100 != 2 || !body.OK || body.Data.Token == "" {
		reason := body.Error
		if reason == "" {
			reason = fmt.Sprintf("HTTP %d", res.StatusCode)
		}
		msg := fmt.Sprintf("面板「%s」登录失败：%s", panel.Label, reason)
		if res.StatusCode >= 400 && res.StatusCode < 500 && res.StatusCode != http.StatusRequestTimeout {
			return "", authError{msg}
		}
		if body.Error != "" {
			return "", authError{msg}
		}
		return "", errors.New(msg)
	}
	if body.Data.MustChangePassword {
		b.setPanelWarning(panel.BaseURL, "面板仍在使用默认管理员密码，请尽快修改")
		logf("面板「%s」仍在使用默认管理员密码，建议尽快在面板内修改", panel.Label)
	} else {
		b.setPanelWarning(panel.BaseURL, "")
	}
	return body.Data.Token, nil
}

func (b *Bridge) farmFetch(index int, method, path string, payload any) (map[string]any, error) {
	return b.farmFetchInternal(index, method, path, payload, false, false)
}

// farmFetchForce 清除登录失败缓存与旧 token，用于「测试」时强制重新登录。
func (b *Bridge) farmFetchForce(index int, method, path string, payload any) (map[string]any, error) {
	b.loginMu.Lock()
	delete(b.loginFail, index)
	delete(b.authBlocked, index)
	b.mu.Lock()
	delete(b.tokens, index)
	b.mu.Unlock()
	b.loginMu.Unlock()
	return b.farmFetch(index, method, path, payload)
}

func (b *Bridge) farmFetchInternal(index int, method, path string, payload any, retried, netRetried bool) (map[string]any, error) {
	panels := b.Panels()
	if index < 0 || index >= len(panels) {
		return nil, errors.New("面板不存在")
	}
	panel := panels[index]

	b.mu.Lock()
	token := b.tokens[index]
	b.mu.Unlock()
	if token == "" {
		var err error
		if token, err = b.login(index); err != nil {
			return nil, err
		}
	}

	var reader io.Reader
	if payload != nil {
		data, err := json.Marshal(payload)
		if err != nil {
			return nil, err
		}
		reader = bytes.NewReader(data)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, method, panel.BaseURL+path, reader)
	if err != nil {
		return nil, err
	}
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("x-admin-token", token)

	res, err := b.client.Do(req)
	if err != nil {
		if method != http.MethodGet {
			return nil, uncertainWriteError{fmt.Sprintf("面板「%s」写入响应中断，请先核实面板状态：%v", panel.Label, err)}
		}
		return nil, fmt.Errorf("面板「%s」请求失败：%v", panel.Label, err)
	}
	defer res.Body.Close()

	if res.StatusCode == http.StatusUnauthorized {
		if !retried {
			b.mu.Lock()
			delete(b.tokens, index)
			b.mu.Unlock()
			b.saveTokens()
			return b.farmFetchInternal(index, method, path, payload, true, netRetried)
		}
		if panel.isToken() {
			msg := fmt.Sprintf("面板「%s」Token 已失效，请在面板左下角重新复制「我的 Token」并更新", panel.Label)
			b.loginMu.Lock()
			b.loginFail[index] = loginFailure{until: time.Now().Add(loginRetryCooldown), msg: msg}
			b.authBlocked[index] = msg
			b.loginMu.Unlock()
			return nil, errors.New(msg)
		}
		if panel.isAdmin() {
			return nil, fmt.Errorf("面板「%s」管理员凭据已失效，请检查用户名和密码后重试", panel.Label)
		}
		return nil, fmt.Errorf("面板「%s」访问 Code 不正确，请在「面板」页更新后重试", panel.Label)
	}

	var body map[string]any
	decodeErr := json.NewDecoder(res.Body).Decode(&body)
	if decodeErr != nil || body == nil {
		if method != http.MethodGet {
			return nil, uncertainWriteError{"写入结果无法确认，请先核实面板状态"}
		}
		return nil, errors.New("面板返回无效 JSON")
	}
	if res.StatusCode >= 500 && method == http.MethodPost && !netRetried && body["ok"] == false {
		time.Sleep(800 * time.Millisecond)
		return b.farmFetchInternal(index, method, path, payload, retried, true)
	}
	if res.StatusCode >= 500 && method != http.MethodGet && body["ok"] != false {
		return nil, uncertainWriteError{"面板写入返回服务器错误，操作结果无法确认"}
	}
	if res.StatusCode/100 != 2 || (body != nil && body["ok"] == false) {
		reason, _ := body["error"].(string)
		if reason == "" {
			reason = fmt.Sprintf("HTTP %d", res.StatusCode)
		}
		return nil, errors.New(reason)
	}
	return body, nil
}

func (b *Bridge) fetchFarmCode(bot Bot) (string, error) {
	data, err := b.ipc.call("get_qq_classic_farm_code", map[string]any{
		"self_id":     bot.SelfID,
		"protocol_id": bot.ProtocolID,
	})
	if err != nil {
		return "", err
	}
	m, _ := data.(map[string]any)
	return pickFarmCode(m)
}

// pickFarmCode 只接受字符串凭据；兼容历史字段名，但不把状态或对象转换为 Code。
func pickFarmCode(m map[string]any) (string, error) {
	keys := []string{"code", "farm_code", "farmCode", "login_code", "loginCode", "auth_code", "authCode"}
	for _, k := range keys {
		raw, ok := m[k].(string)
		if !ok {
			continue
		}
		raw = strings.TrimSpace(raw)
		if raw == "" || raw == "<nil>" || (len(raw) <= 3 && strings.Trim(raw, "0123456789") == "") {
			continue
		}
		return raw, nil
	}
	// 原始返回值可能含登录凭据，不进入日志、管理端错误或诊断信息。
	return "", errors.New("框架未返回有效的字符串农场 Code")
}

/* ---------- 推送 ---------- */

// PushAccount 推送并记录连续失败次数，用于告警与面板状态展示。
func (b *Bridge) PushAccount(bot Bot, index int) (map[string]any, error) {
	b.cfg.operationMu.RLock()
	defer b.cfg.operationMu.RUnlock()
	return b.pushAccountTracked(bot, index)
}
func (b *Bridge) pushAccountTracked(bot Bot, index int) (map[string]any, error) {
	started := time.Now()
	res, err := b.pushAccount(bot, index)
	if res["busy"] != true {
		b.recordPanelCircuit(index, err, time.Since(started))
	}
	if b.ops != nil {
		b.ops.Record(bot, index, res, err)
		if err == nil && res["busy"] != true {
			b.ops.completeWaiting(bot, index)
		}
	}
	if busy, _ := res["busy"].(bool); busy {
		return res, err
	}
	b.trackPush(index, err)
	return res, err
}

func (b *Bridge) pushAccount(bot Bot, index int) (map[string]any, error) {
	panels := b.Panels()
	if index < 0 || index >= len(panels) {
		return nil, errors.New("目标面板不存在")
	}
	panel := panels[index]
	// 同一账号同一面板同时只允许一个推送在途：巡检/定时/手动叠加时直接跳过
	pushKey := fmt.Sprintf("%s:%d:%d", panel.BaseURL, bot.SelfID, bot.ProtocolID)
	b.pushingMu.Lock()
	if b.pushing[pushKey] {
		b.pushingMu.Unlock()
		return map[string]any{"uin": strconv.FormatInt(bot.SelfID, 10), "skipped": true, "busy": true, "panel": panel.Label}, nil
	}
	b.pushing[pushKey] = true
	b.pushingMu.Unlock()
	defer func() {
		b.pushingMu.Lock()
		delete(b.pushing, pushKey)
		b.pushingMu.Unlock()
	}()

	code, err := b.fetchFarmCode(bot)
	if err != nil {
		return nil, err
	}
	list, err := b.farmFetch(index, http.MethodGet, "/api/accounts", nil)
	if err != nil {
		return nil, err
	}
	uin := strconv.FormatInt(bot.SelfID, 10)
	name := bot.Nickname
	if name == "" {
		name = "QQ" + uin
	}
	var existingID any
	existingCode := ""
	existingRunning := false
	existingName := ""
	nameConflict := false
	if data, ok := list["data"].(map[string]any); ok {
		if arr, ok := data["accounts"].([]any); ok {
			var byName map[string]any
			for _, item := range arr {
				acc, _ := item.(map[string]any)
				qq := fmt.Sprintf("%v", acc["qq"])
				u := fmt.Sprintf("%v", acc["uin"])
				accName := fmt.Sprintf("%v", acc["name"])
				if qq == uin || u == uin {
					existingID = acc["id"]
					existingCode = fmt.Sprintf("%v", acc["code"])
					existingRunning, _ = acc["running"].(bool)
					if accName != "<nil>" {
						existingName = strings.TrimSpace(accName)
					}
					break
				}
				// 404 面板以备注名识别账号：同名但已有其他 QQ 归属时不能复用，否则会覆盖对方
				if panel.isAdmin() && accName == name {
					if (u == "" || u == "<nil>") && (qq == "" || qq == "<nil>") {
						byName = acc
					} else {
						nameConflict = true
					}
				}
			}
			if existingID == nil && byName != nil {
				existingID = byName["id"]
				existingCode = fmt.Sprintf("%v", byName["code"])
				existingRunning, _ = byName["running"].(bool)
				if n := fmt.Sprintf("%v", byName["name"]); n != "<nil>" {
					existingName = strings.TrimSpace(n)
				}
			}
		}
	}
	if panel.isAdmin() {
		switch {
		case existingName != "":
			// 保留面板内已有备注，避免定时推送覆盖用户改名
			name = existingName
		case existingID == nil && nameConflict:
			name = fmt.Sprintf("%s（%s）", name, uin)
		}
	}
	// Code 未变化时不重复 POST：避免无谓重启面板会话
	if existingID != nil && strings.TrimSpace(existingCode) == strings.TrimSpace(code) && existingCode != "" && existingCode != "<nil>" && (panel.isAdmin() || existingRunning) {
		// 404 面板更新已停止账号时不会自动启动，这里直接补启动
		if panel.isAdmin() && !existingRunning {
			if err := b.startAccount(index, existingID); err != nil {
				return nil, err
			}
			b.mu.Lock()
			b.pushTimes[uin] = time.Now().UnixMilli()
			b.pushTimes[targetPushKey(panel.BaseURL, bot)] = b.pushTimes[uin]
			b.mu.Unlock()
			b.saveActivity()
			ok := true
			nick := ""
			if bot.Nickname != "" {
				nick = "（" + bot.Nickname + "）"
			}
			b.LogActivity("push", fmt.Sprintf("%s%s → %s：Code 未变化，已启动账号", uin, nick, panel.Label), "", &ok)
			return map[string]any{"uin": uin, "updated": false, "skipped": true, "started": true, "panel": panel.Label}, nil
		}
		b.mu.Lock()
		b.pushTimes[uin] = time.Now().UnixMilli()
		b.pushTimes[targetPushKey(panel.BaseURL, bot)] = b.pushTimes[uin]
		b.mu.Unlock()
		b.saveActivity()
		ok := true
		nick := ""
		if bot.Nickname != "" {
			nick = "（" + bot.Nickname + "）"
		}
		b.LogActivity("push", fmt.Sprintf("%s%s → %s：Code 未变化，已跳过", uin, nick, panel.Label), "", &ok)
		return map[string]any{"uin": uin, "updated": false, "skipped": true, "panel": panel.Label}, nil
	}
	payload := buildAccountPayload(panel, code, uin, name, existingID)
	if _, err := b.farmFetch(index, http.MethodPost, "/api/accounts", payload); err != nil {
		return nil, err
	}
	updated := existingID != nil
	started := !updated || (!panel.isAdmin() && !existingRunning)
	var startErr error
	startNote := ""
	if panel.isAdmin() && updated && !existingRunning {
		if err := b.startAccount(index, existingID); err != nil {
			startErr = fmt.Errorf("账号已写入，但启动失败：%w", err)
			startNote = "，启动失败：" + err.Error()
		} else {
			started = true
		}
	}
	b.mu.Lock()
	b.pushTimes[uin] = time.Now().UnixMilli()
	b.pushTimes[targetPushKey(panel.BaseURL, bot)] = b.pushTimes[uin]
	b.mu.Unlock()
	b.saveActivity()
	ok := true
	action := "Code 已更新"
	if !updated {
		action = "新增账号并启动"
	} else if started {
		action = "Code 已更新并启动"
	}
	ok = startErr == nil
	action += startNote
	nick := ""
	if bot.Nickname != "" {
		nick = "（" + bot.Nickname + "）"
	}
	b.LogActivity("push", fmt.Sprintf("%s%s → %s：%s", uin, nick, panel.Label, action), "", &ok)
	return map[string]any{"uin": uin, "updated": updated, "started": started, "panel": panel.Label}, startErr
}

// buildAccountPayload 按面板类型组装账号写入参数：
// 旧版依赖 startAfterSave，404 更新已停止账号时需单独调用 start。
func buildAccountPayload(panel Panel, code, uin, name string, existingID any) map[string]any {
	payload := map[string]any{
		"code": code, "uin": uin, "qq": uin, "name": name, "platform": "qq",
	}
	if !panel.isAdmin() {
		payload["loginType"] = "manual"
		payload["startAfterSave"] = true
	}
	if existingID != nil {
		payload["id"] = existingID
	}
	return payload
}

func (b *Bridge) startAccount(index int, id any) error {
	accountID := accountIDString(id)
	if accountID == "" {
		return errors.New("面板账号 ID 缺失")
	}
	_, err := b.farmFetch(index, http.MethodPost, "/api/accounts/"+url.PathEscape(accountID)+"/start", nil)
	return err
}

func accountIDString(v any) string {
	switch id := v.(type) {
	case string:
		return strings.TrimSpace(id)
	case float64:
		return strconv.FormatInt(int64(id), 10)
	case json.Number:
		return id.String()
	}
	return strings.TrimSpace(fmt.Sprintf("%v", v))
}

func (b *Bridge) PushAllOnline(index int) []map[string]any {
	panels := b.Panels()
	if len(panels) == 0 {
		logf("尚未配置面板，跳过推送（请在管理端「面板」页添加）")
		return nil
	}
	bots, err := b.botList()
	if err != nil {
		logf("获取账号列表失败：%v", err)
		return nil
	}
	targets := make([]Bot, 0, len(bots))
	skipped := 0
	for _, bot := range bots {
		if !bot.Online {
			continue
		}
		if bot.isAndroid() {
			targets = append(targets, bot)
		} else {
			skipped++
		}
	}
	if skipped > 0 {
		logf("推送全部：跳过 %d 个非 Android 协议账号（仅 Android 支持农场 Code）", skipped)
	}
	if len(targets) == 0 {
		return []map[string]any{}
	}

	results := make([]map[string]any, len(targets))
	sem := make(chan struct{}, 2)
	var wg sync.WaitGroup
	for i, bot := range targets {
		wg.Add(1)
		go func(i int, bot Bot) {
			defer wg.Done()
			defer func() {
				if r := recover(); r != nil {
					results[i] = map[string]any{"self_id": bot.SelfID, "protocol_id": bot.ProtocolID, "ok": false, "error": fmt.Sprintf("panic: %v", r)}
				}
			}()
			sem <- struct{}{}
			defer func() { <-sem }()
			res, err := b.PushAccount(bot, index)
			if err != nil {
				fail := false
				b.LogActivity("push", fmt.Sprintf("%d 推送失败：%v", bot.SelfID, err), "", &fail)
				results[i] = map[string]any{"self_id": bot.SelfID, "protocol_id": bot.ProtocolID, "ok": false, "error": err.Error()}
				// 失败后 30 秒自动重试一次（不阻塞本次响应）
				if !isUncertainWrite(err) {
					b.retryPushLater(bot, index)
				}
				return
			}
			out := map[string]any{"self_id": bot.SelfID, "protocol_id": bot.ProtocolID, "ok": true}
			for k, v := range res {
				out[k] = v
			}
			results[i] = out
		}(i, bot)
	}
	wg.Wait()
	return results
}

// Broadcast 把同一账号推送到全部面板，返回逐面板结果。
func (b *Bridge) Broadcast(bot Bot) ([]map[string]any, error) {
	panels := b.Panels()
	if len(panels) == 0 {
		return nil, errors.New("尚未配置面板")
	}
	results := make([]map[string]any, 0, len(panels))
	okN, failN := 0, 0
	for i, p := range panels {
		res, err := b.PushAccount(bot, i)
		if err != nil {
			failN++
			results = append(results, map[string]any{"panel": p.Label, "ok": false, "error": err.Error()})
			continue
		}
		okN++
		results = append(results, map[string]any{"panel": p.Label, "ok": true, "skipped": res["skipped"] == true})
	}
	good := failN == 0
	b.LogActivity("push", fmt.Sprintf("%d 广播 %d 个面板：成功 %d / 失败 %d", bot.SelfID, len(panels), okN, failN), "", &good)
	if okN == 0 {
		return results, errors.New("所有面板推送均失败")
	}
	return results, nil
}

// retryPushLater 失败后按 30s → 2min → 5min 退避重试三次；同一账号同一面板只保留一条重试链。
func (b *Bridge) retryPushLater(bot Bot, index int) {
	ps := b.Panels()
	if b.ops != nil && index >= 0 && index < len(ps) {
		_, _ = b.ops.Enqueue(bot, ps[index].BaseURL, "manual", 30*time.Second)
	}
}

// PanelCircuitOpen 判断面板是否处于自动任务熔断期。手动推送不受此状态阻塞。
func (b *Bridge) PanelCircuitOpen(baseURL string) bool {
	b.circuitMu.Lock()
	defer b.circuitMu.Unlock()
	h := b.circuits[baseURL]
	return h.OpenedUntil > time.Now().UnixMilli()
}

func (b *Bridge) panelCircuitInfo(baseURL string) panelCircuit {
	b.circuitMu.Lock()
	defer b.circuitMu.Unlock()
	return b.circuits[baseURL]
}

func (b *Bridge) recordPanelCircuit(index int, err error, latency time.Duration) (opened bool) {
	panels := b.Panels()
	if index < 0 || index >= len(panels) {
		return false
	}
	base, label := panels[index].BaseURL, panels[index].Label
	now := time.Now().UnixMilli()
	farm := b.cfg.Get()
	limit := clampCircuitFails(farm.CircuitFails)
	cooldown := int64(clampCircuitCooldown(farm.CircuitCooldownMinutes)) * 60_000
	b.circuitMu.Lock()
	if b.circuits == nil {
		b.circuits = map[string]panelCircuit{}
	}
	h := b.circuits[base]
	h.LastLatency = latency.Milliseconds()
	if err == nil {
		wasOpen := h.OpenedUntil != 0
		h.Failures, h.OpenedUntil, h.LastError, h.LastSuccess = 0, 0, "", now
		h.ProbeInFlight = false
		b.circuits[base] = h
		b.circuitMu.Unlock()
		if wasOpen {
			b.LogActivity("panel", fmt.Sprintf("面板「%s」熔断已解除", label), "健康检查或推送已恢复", nil)
			b.notify("面板已恢复", fmt.Sprintf("面板「%s」已恢复自动推送", label), "ok")
		}
		return false
	}
	h.Failures++
	h.ProbeInFlight = false
	h.LastFailure = now
	h.LastError = b.redact(err.Error())
	if h.Failures >= limit && h.OpenedUntil <= now {
		h.OpenedUntil = now + cooldown
		opened = true
	}
	b.circuits[base] = h
	b.circuitMu.Unlock()
	if opened {
		reason := h.LastError
		if len(reason) > 160 {
			reason = reason[:160]
		}
		b.LogActivity("panel", fmt.Sprintf("面板「%s」已暂时熔断", label), fmt.Sprintf("连续失败 %d 次，%d 分钟后自动恢复探测：%s", h.Failures, cooldown/60_000, reason), nil)
		b.notify("面板自动熔断", fmt.Sprintf("面板「%s」连续失败 %d 次，已暂停自动推送", label, h.Failures), "error")
	}
	return opened
}

// trackPush 更新面板连续失败计数；达到阈值时触发一次告警，恢复后自动清除。
func (b *Bridge) trackPush(index int, err error) {
	panels := b.Panels()
	if index < 0 || index >= len(panels) {
		return
	}
	panel := panels[index]
	limit := b.cfg.Get().AlertFails
	if limit <= 0 {
		limit = 3
	}
	if err == nil {
		b.alertMu.Lock()
		was := b.alertOn[panel.BaseURL]
		delete(b.panelFails, panel.BaseURL)
		delete(b.alertOn, panel.BaseURL)
		b.alertMu.Unlock()
		if was {
			b.LogActivity("panel", fmt.Sprintf("面板「%s」推送已恢复正常", panel.Label), "", nil)
			b.notify("面板推送恢复", fmt.Sprintf("面板「%s」已恢复接收推送", panel.Label), "ok")
		}
		return
	}
	b.alertMu.Lock()
	b.panelFails[panel.BaseURL]++
	fails := b.panelFails[panel.BaseURL]
	fire := fails >= limit && !b.alertOn[panel.BaseURL]
	if fire {
		b.alertOn[panel.BaseURL] = true
	}
	b.alertMu.Unlock()
	if fire {
		reason := err.Error()
		if len(reason) > 160 {
			reason = reason[:160]
		}
		fail := false
		b.LogActivity("panel", fmt.Sprintf("面板「%s」连续 %d 次推送失败", panel.Label, fails), reason, &fail)
		b.notify("推送连续失败", fmt.Sprintf("面板「%s」连续 %d 次推送失败：%s", panel.Label, fails, reason), "error")
	}
}

// raiseAlert 重试耗尽等场景直接告警（同一面板只提醒一次，成功推送后复位）。
func (b *Bridge) raiseAlert(index int, reason string) {
	panels := b.Panels()
	if index < 0 || index >= len(panels) {
		return
	}
	panel := panels[index]
	b.alertMu.Lock()
	if b.alertOn[panel.BaseURL] {
		b.alertMu.Unlock()
		return
	}
	b.alertOn[panel.BaseURL] = true
	b.alertMu.Unlock()
	b.notify("推送持续失败", fmt.Sprintf("面板「%s」%s", panel.Label, reason), "error")
}

// alertInfo 返回某面板的连续失败次数与告警状态。
func (b *Bridge) alertInfo(baseURL string) (int, bool) {
	b.alertMu.Lock()
	defer b.alertMu.Unlock()
	return b.panelFails[baseURL], b.alertOn[baseURL]
}

// RetryQueue 返回当前排队中的失败重试任务。
func (b *Bridge) RetryQueue() []map[string]any {
	if b.ops != nil {
		out := []map[string]any{}
		for _, t := range b.ops.Tasks() {
			if t.Status == "retry_wait" {
				out = append(out, map[string]any{"self_id": t.SelfID, "panel": t.Panel, "attempt": t.Attempt + 1, "next_at": t.NextAt, "task_id": t.ID})
			}
		}
		return out
	}
	b.pushingMu.Lock()
	defer b.pushingMu.Unlock()
	out := make([]map[string]any, 0, len(b.retryInfo))
	for _, item := range b.retryInfo {
		cp := make(map[string]any, len(item))
		for k, v := range item {
			cp[k] = v
		}
		out = append(out, cp)
	}
	return out
}

// notify 异步 POST 告警到用户配置的 Webhook；失败只记日志，不影响主流程。
func (b *Bridge) notify(title, detail, level string) {
	url := strings.TrimSpace(b.cfg.Get().Webhook)
	if !strings.HasPrefix(url, "http://") && !strings.HasPrefix(url, "https://") {
		return
	}
	go func() {
		defer func() {
			if r := recover(); r != nil {
				logf("告警通知 panic：%v", r)
			}
		}()
		payload := map[string]any{
			"title": title, "detail": detail, "level": level,
			"text":   title + "\n" + detail,
			"plugin": pluginID, "version": version, "instance": instanceID,
			"time": time.Now().UnixMilli(),
		}
		data, err := json.Marshal(payload)
		if err != nil {
			logf("告警通知序列化失败：%v", err)
			return
		}
		req, err := http.NewRequest(http.MethodPost, url, bytes.NewReader(data))
		if err != nil {
			logf("告警通知构造失败：%v", err)
			return
		}
		req.Header.Set("Content-Type", "application/json")
		client := &http.Client{Timeout: 6 * time.Second}
		resp, err := client.Do(req)
		if err != nil {
			logf("告警通知发送失败：%v", err)
			return
		}
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 2048))
		resp.Body.Close()
		if resp.StatusCode >= 300 {
			logf("告警通知失败：HTTP %d", resp.StatusCode)
		}
	}()
}

func (b *Bridge) TestPanel(index int) (map[string]any, error) {
	b.cfg.operationMu.RLock()
	defer b.cfg.operationMu.RUnlock()
	panels := b.Panels()
	if index < 0 || index >= len(panels) {
		return nil, errors.New("目标面板不存在")
	}
	started := time.Now()
	list, err := b.farmFetchForce(index, http.MethodGet, "/api/accounts", nil)
	b.recordPanelCircuit(index, err, time.Since(started))
	if err != nil {
		return nil, err
	}
	accounts, running := 0, 0
	if data, ok := list["data"].(map[string]any); ok {
		if arr, ok := data["accounts"].([]any); ok {
			accounts = len(arr)
			for _, item := range arr {
				acc, _ := item.(map[string]any)
				if r, ok := acc["running"].(bool); ok && r {
					running++
				}
			}
		}
	}
	latency := time.Since(started)
	return map[string]any{
		"panel": panels[index].Label, "ok": true, "accounts": accounts, "running": running,
		"ms": latency.Milliseconds(), "warning": b.panelWarning(panels[index].BaseURL),
	}, nil
}

func (b *Bridge) PanelStatus() []map[string]any { return b.PanelStatusEach(nil) }

// Each completed panel is published without waiting for slower peers.
func (b *Bridge) PanelStatusEach(publish func(int, map[string]any)) []map[string]any {
	b.cfg.operationMu.RLock()
	defer b.cfg.operationMu.RUnlock()
	panels := b.Panels()
	out := make([]map[string]any, len(panels))
	var wg sync.WaitGroup
	for i, panel := range panels {
		wg.Add(1)
		go func(i int, panel Panel) {
			defer wg.Done()
			defer func() {
				if r := recover(); r != nil {
					out[i] = map[string]any{"label": panel.Label, "baseUrl": panel.BaseURL, "ok": false, "error": "检测异常，请重新检测或查看日志", "failureKind": "unknown", "failureHint": "检测异常，请重新检测或查看日志", "accounts": []any{}}
				}
				if out[i] != nil {
					out[i]["checkedAt"] = time.Now().UnixMilli()
					if publish != nil {
						publish(i, out[i])
					}
				}
			}()
			item := map[string]any{
				"label": panel.Label, "baseUrl": panel.BaseURL,
				"hasCode": panel.AccessCode != "", "mode": panel.mode(),
				"username": panel.Username, "hasPassword": panel.Password != "",
				"hasToken": panel.Token != "", "hasAuth": panel.hasAuth(), "ok": false, "error": "", "ms": 0,
				"warning": b.panelWarning(panel.BaseURL), "accounts": []any{},
			}
			started := time.Now()
			list, err := b.fetchPanelStatus(i, panel.BaseURL)
			latency := time.Since(started)
			if err != nil {
				item["error"] = err.Error()
			} else {
				item["ms"] = latency.Milliseconds()
				item["ok"] = true
				accounts := []any{}
				if data, ok := list["data"].(map[string]any); ok {
					if arr, ok := data["accounts"].([]any); ok {
						for _, raw := range arr {
							acc, _ := raw.(map[string]any)
							code := ""
							if c, ok := acc["code"].(string); ok && c != "" {
								code = c
								if len(code) > 10 {
									code = code[:10] + "…"
								}
							}
							uin := fmt.Sprintf("%v", acc["qq"])
							if uin == "<nil>" || uin == "" {
								uin = fmt.Sprintf("%v", acc["uin"])
							}
							var running any
							if r, ok := acc["running"].(bool); ok {
								running = r
							}
							accounts = append(accounts, map[string]any{
								"id": acc["id"], "uin": uin, "name": acc["name"],
								"hasCode": code != "", "platform": acc["platform"], "running": running,
							})
						}
					}
				}
				item["accounts"] = accounts
			}
			if msg := b.authBlockedMessage(i); msg != "" {
				item["authBlocked"] = true
				item["authError"] = msg
			}
			b.stateMu.Lock()
			previous, seen := b.panelState[panel.BaseURL]
			nowOK, _ := item["ok"].(bool)
			if seen && previous != nowOK {
				msg := fmt.Sprintf("面板「%s」已恢复连接", panel.Label)
				if !nowOK {
					reason := fmt.Sprintf("%v", item["error"])
					if len(reason) > 100 {
						reason = reason[:100]
					}
					msg = fmt.Sprintf("面板「%s」连接异常：%s", panel.Label, reason)
				}
				b.LogActivity("panel", msg, "", nil)
			}
			b.panelState[panel.BaseURL] = nowOK
			b.stateMu.Unlock()
			fails, alerting := b.alertInfo(panel.BaseURL)
			item["fails"] = fails
			item["alert"] = alerting
			circuit := b.panelCircuitInfo(panel.BaseURL)
			item["circuitFailures"] = circuit.Failures
			item["circuitOpen"] = circuit.OpenedUntil > time.Now().UnixMilli()
			item["circuitUntil"] = circuit.OpenedUntil
			item["circuitRecovering"] = circuit.OpenedUntil != 0 && circuit.OpenedUntil <= time.Now().UnixMilli()
			item["lastError"] = circuit.LastError
			item["lastSuccessAt"] = circuit.LastSuccess
			item["lastLatencyMs"] = circuit.LastLatency
			if msg, ok := item["error"].(string); ok {
				item["error"] = b.redact(msg)
			}
			if msg, ok := item["authError"].(string); ok {
				item["authError"] = b.redact(msg)
			}
			if err != nil {
				kind, hint := classifyPanelFailure(err, item["authBlocked"] == true, panel.hasAuth())
				item["failureKind"], item["failureHint"] = kind, hint
			}
			out[i] = item
		}(i, panel)
	}
	wg.Wait()
	return out
}

/* ---------- 事件与定时任务 ---------- */

const (
	onlineEventCheckAttempts = 6
	onlineEventCheckInterval = 300 * time.Millisecond
	onlineEventCheckTimeout  = 5 * time.Second
)

func (b *Bridge) botList() ([]Bot, error) {
	return b.botListContext(context.Background())
}

func (b *Bridge) botListContext(ctx context.Context) ([]Bot, error) {
	data, err := b.ipc.callContext(ctx, "get_bot_list", map[string]any{})
	if err != nil {
		return nil, err
	}
	raw, err := json.Marshal(data)
	if err != nil {
		return nil, err
	}
	var bots []Bot
	if err := json.Unmarshal(raw, &bots); err != nil {
		return nil, err
	}
	for i := range bots {
		bots[i].normalize()
	}
	return bots, nil
}

func (b *Bridge) OnBotOnline(event map[string]any) {
	selfID := int64(toFloat(event["self_id"]))
	protoID := int64(toFloat(event["protocol_id"]))
	key := fmt.Sprintf("%d:%d", selfID, protoID)
	farm := b.cfg.Get()
	b.mu.Lock()
	if b.onlineEventInFlight == nil {
		b.onlineEventInFlight = map[string]bool{}
	}
	if b.onlineEventInFlight[key] {
		b.mu.Unlock()
		return
	}
	if farm.Enabled && farm.PushOnLogin && time.Now().UnixMilli()-b.lastAutoPush[key] < 60_000 {
		b.mu.Unlock()
		logf("QQ %d（协议 %d）60 秒内已自动推送过，跳过", selfID, protoID)
		return
	}
	b.onlineEventInFlight[key] = true
	b.mu.Unlock()
	defer func() {
		b.mu.Lock()
		delete(b.onlineEventInFlight, key)
		b.mu.Unlock()
	}()

	ctx, cancel := context.WithTimeout(context.Background(), onlineEventCheckTimeout)
	defer cancel()
	var me Bot
	found, online := false, false
	var lastErr error
	for attempt := 0; attempt < onlineEventCheckAttempts; attempt++ {
		found = false
		bots, err := b.botListContext(ctx)
		if err != nil {
			lastErr = err
		} else {
			lastErr = nil
			for i := range bots {
				if bots[i].SelfID == selfID && bots[i].ProtocolID == protoID {
					me = bots[i]
					found = true
					break
				}
			}
			if found && me.Online {
				online = true
				break
			}
		}
		if ctx.Err() != nil {
			break
		}
		if attempt+1 < onlineEventCheckAttempts {
			select {
			case <-ctx.Done():
				break
			case <-time.After(onlineEventCheckInterval):
			}
		}
	}
	if lastErr != nil {
		logf("上线事件处理失败（QQ %d）：%v", selfID, lastErr)
		return
	}
	if !found {
		logf("QQ %d（协议 %d）上线后仍未出现在账号列表，忽略事件", selfID, protoID)
		return
	}
	if !online {
		logf("QQ %d（协议 %d）上线状态未确认，跳过自动推送", selfID, protoID)
		return
	}
	if !me.isAndroid() {
		logf("QQ %d（%s 协议）不支持农场 Code，忽略上线事件", selfID, me.Platform)
		return
	}
	b.appendActivity(Activity{Time: time.Now().UnixMilli(), Type: "online", SelfID: strconv.FormatInt(selfID, 10), ProtocolID: protoID, Message: fmt.Sprintf("QQ %d（协议 %d）上线", selfID, protoID)})

	if !farm.Enabled || !farm.PushOnLogin {
		return
	}
	panels := b.Panels()
	if len(panels) == 0 {
		logf("尚未配置面板，跳过自动推送")
		return
	}
	queued := b.QueueAutomatic(me)
	if queued == 0 {
		logf("QQ %d（协议 %d）没有符合自动路由的面板，跳过推送", selfID, protoID)
		return
	}
	b.mu.Lock()
	b.lastAutoPush[key] = time.Now().UnixMilli()
	b.mu.Unlock()
	logf("farm-bot 自动任务已排队：QQ %d（%d 项）", selfID, queued)
}

func (b *Bridge) OnBotOffline(event map[string]any) {
	selfID := int64(toFloat(event["self_id"]))
	protoID := int64(toFloat(event["protocol_id"]))
	if bots, err := b.botList(); err == nil {
		for _, bot := range bots {
			if bot.SelfID == selfID && bot.ProtocolID == protoID && !bot.isAndroid() {
				logf("QQ %d（%s 协议）离线，不记录动态", selfID, bot.Platform)
				return
			}
		}
	}
	msg := fmt.Sprintf("QQ %d 离线", selfID)
	if text, ok := event["err_msg"].(string); ok && text != "" {
		msg += "：" + text
	}
	b.appendActivity(Activity{Time: time.Now().UnixMilli(), Type: "offline", SelfID: strconv.FormatInt(selfID, 10), ProtocolID: protoID, Message: msg})
}

func (b *Bridge) RefreshStaleCodes() []map[string]any {
	farm := b.cfg.Get()
	if !farm.Enabled || farm.StaleHours <= 0 || len(b.Panels()) == 0 {
		return nil
	}
	bots, err := b.botList()
	if err != nil {
		return nil
	}
	results := []map[string]any{}
	for _, bot := range bots {
		if !bot.Online || !bot.isAndroid() {
			continue
		}
		for _, base := range b.ops.Targets(bot, true) {
			b.mu.Lock()
			ts, ok := b.pushTimes[targetPushKey(base, bot)]
			if !ok {
				ts, ok = b.pushTimes[strconv.FormatInt(bot.SelfID, 10)]
			}
			b.mu.Unlock()
			if !ok || time.Now().UnixMilli()-ts <= int64(farm.StaleHours)*3600_000 {
				continue
			}
			_, err := b.ops.Enqueue(bot, base, "automatic", 0)
			results = append(results, map[string]any{"self_id": bot.SelfID, "panel_url": base, "ok": err == nil, "queued": true})
		}
	}
	if len(results) > 0 {
		okCount := 0
		for _, r := range results {
			if r["ok"] == true {
				okCount++
			}
		}
		logf("Code 保鲜：重推 %d/%d 个过期账号", okCount, len(results))
	}
	return results
}

// Schedule 返回下次自动刷新 / 保鲜检查 / 自动巡检的时间戳（毫秒，0 表示未启用）。
func (b *Bridge) Schedule() (int64, int64, int64) {
	b.nextMu.Lock()
	defer b.nextMu.Unlock()
	return b.nextRefreshAt, b.nextStaleAt, b.nextRepairAt
}

func (b *Bridge) setSchedule(refreshAt, staleAt, repairAt int64) {
	b.nextMu.Lock()
	b.nextRefreshAt = refreshAt
	b.nextStaleAt = staleAt
	b.nextRepairAt = repairAt
	b.nextMu.Unlock()
}

// StartTimers 依据当前配置重建定时任务（定时刷新 + Code 保鲜 + 自动巡检）。
func (b *Bridge) StartTimers() {
	b.StopTimers()
	farm := b.cfg.Get()
	b.setSchedule(0, 0, 0)
	if !farm.Enabled {
		return
	}
	if farm.RefreshMinutes > 0 {
		stop := make(chan struct{})
		b.timerMu.Lock()
		b.stopChans = append(b.stopChans, stop)
		b.timerMu.Unlock()
		interval := time.Duration(farm.RefreshMinutes) * time.Minute
		b.nextMu.Lock()
		b.nextRefreshAt = time.Now().Add(interval).UnixMilli()
		b.nextMu.Unlock()
		go func() {
			ticker := time.NewTicker(interval)
			defer ticker.Stop()
			for {
				select {
				case <-ticker.C:
					b.nextMu.Lock()
					b.nextRefreshAt = time.Now().Add(interval).UnixMilli()
					b.nextMu.Unlock()
					if !b.cfg.Get().Enabled {
						return
					}
					b.PushAutomaticAll()
				case <-stop:
					return
				}
			}
		}()
		logf("farm-bot Code 定时刷新已开启：每 %d 分钟", farm.RefreshMinutes)
	}
	if farm.StaleHours > 0 {
		stop := make(chan struct{})
		b.timerMu.Lock()
		b.stopChans = append(b.stopChans, stop)
		b.timerMu.Unlock()
		b.nextMu.Lock()
		b.nextStaleAt = time.Now().Add(10 * time.Minute).UnixMilli()
		b.nextMu.Unlock()
		go func() {
			ticker := time.NewTicker(10 * time.Minute)
			defer ticker.Stop()
			for {
				select {
				case <-ticker.C:
					b.nextMu.Lock()
					b.nextStaleAt = time.Now().Add(10 * time.Minute).UnixMilli()
					b.nextMu.Unlock()
					cur := b.cfg.Get()
					if !cur.Enabled || cur.StaleHours <= 0 {
						return
					}
					b.RefreshStaleCodes()
				case <-stop:
					return
				}
			}
		}()
		logf("farm-bot Code 保鲜已开启：Code 超过 %d 小时自动重推", farm.StaleHours)
	}
	if farm.AutoRepair && farm.RepairMinutes > 0 {
		stop := make(chan struct{})
		b.timerMu.Lock()
		b.stopChans = append(b.stopChans, stop)
		b.timerMu.Unlock()
		interval := time.Duration(farm.RepairMinutes) * time.Minute
		b.nextMu.Lock()
		b.nextRepairAt = time.Now().Add(interval).UnixMilli()
		b.nextMu.Unlock()
		go func() {
			ticker := time.NewTicker(interval)
			defer ticker.Stop()
			for {
				select {
				case <-ticker.C:
					b.nextMu.Lock()
					b.nextRepairAt = time.Now().Add(interval).UnixMilli()
					b.nextMu.Unlock()
					cur := b.cfg.Get()
					if !cur.Enabled || !cur.AutoRepair {
						return
					}
					b.RepairMissing()
				case <-stop:
					return
				}
			}
		}()
		logf("farm-bot 自动巡检已开启：每 %d 分钟检查面板账号状态", farm.RepairMinutes)
	}
}

// RepairMissing 自动巡检：面板内已停止的账号补推恢复；
// 已推送过但被删除的账号只补回当前面板（避免把账号自动加进用户未接入的面板）。
func (b *Bridge) RepairMissing() []map[string]any {
	farm := b.cfg.Get()
	panels := b.Panels()
	results := []map[string]any{}
	if !farm.Enabled || len(panels) == 0 {
		return results
	}
	if !b.repairing.CompareAndSwap(false, true) {
		return results
	}
	defer b.repairing.Store(false)

	bots, err := b.botList()
	if err != nil {
		logf("自动巡检获取账号列表失败：%v", err)
		return results
	}
	online := map[int64]Bot{}
	for _, bot := range bots {
		if bot.Online && bot.isAndroid() {
			online[bot.SelfID] = bot
		}
	}
	if len(online) == 0 {
		return results
	}

	for i, panel := range panels {
		list, err := b.farmFetch(i, http.MethodGet, "/api/accounts", nil)
		if err != nil {
			logf("自动巡检读取面板「%s」失败：%v", panel.Label, err)
			continue
		}
		present := map[string]map[string]any{}
		if data, ok := list["data"].(map[string]any); ok {
			if arr, ok := data["accounts"].([]any); ok {
				for _, item := range arr {
					acc, _ := item.(map[string]any)
					uin := fmt.Sprintf("%v", acc["qq"])
					if uin == "<nil>" || uin == "" {
						uin = fmt.Sprintf("%v", acc["uin"])
					}
					present[uin] = acc
				}
			}
		}
		for selfID, bot := range online {
			if b.ops != nil && !b.ops.AutoAllowed(bot, panel.BaseURL) {
				continue
			}
			uin := strconv.FormatInt(selfID, 10)
			acc, exists := present[uin]
			reason := ""
			if exists {
				if running, isBool := acc["running"].(bool); isBool && !running {
					reason = "面板账号已停止"
				}
			} else {
				if _, pushed := b.PushTime(selfID); pushed {
					reason = "面板账号缺失"
				}
			}
			if reason == "" {
				continue
			}
			if b.ops != nil {
				_, err := b.ops.Enqueue(bot, panel.BaseURL, "automatic", 0)
				results = append(results, map[string]any{"uin": uin, "panel": panel.Label, "reason": reason, "ok": err == nil, "queued": true})
			}
		}
	}
	if len(results) > 0 {
		okCount := 0
		for _, r := range results {
			if r["ok"] == true {
				okCount++
			}
		}
		logf("自动巡检：补推 %d/%d 个账号", okCount, len(results))
	}
	return results
}

// StartConfigWatcher 每 30 秒检查 config.json 是否被外部修改，变更后热加载并重建定时任务。
func (b *Bridge) StartConfigWatcher() {
	go func() {
		ticker := time.NewTicker(30 * time.Second)
		defer ticker.Stop()
		for range ticker.C {
			before := b.Panels()
			changed, err := b.cfg.ReloadIfChanged()
			if err != nil || !changed {
				continue
			}
			after := b.Panels()
			if !samePanelURLs(before, after) || !samePanelAuth(before, after) {
				b.clearTokens()
			}
			b.ops.SetConcurrency(b.cfg.Get().MaxConcurrent)
			b.StartTimers()
			logf("检测到 config.json 外部变更，已热加载并重建定时任务")
		}
	}()
}

func samePanelURLs(a, b []Panel) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i].BaseURL != b[i].BaseURL {
			return false
		}
	}
	return true
}

// samePanelAuth 判断面板登录凭据是否未变；变更后需重新登录。
func samePanelAuth(a, b []Panel) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i].AccessCode != b[i].AccessCode || a[i].Username != b[i].Username || a[i].Password != b[i].Password || a[i].Token != b[i].Token || a[i].mode() != b[i].mode() {
			return false
		}
	}
	return true
}

func (b *Bridge) StopTimers() {
	b.timerMu.Lock()
	defer b.timerMu.Unlock()
	for _, ch := range b.stopChans {
		close(ch)
	}
	b.stopChans = nil
}

func toFloat(v any) float64 {
	switch n := v.(type) {
	case float64:
		return n
	case int:
		return float64(n)
	case int64:
		return float64(n)
	case json.Number:
		f, _ := n.Float64()
		return f
	case string:
		f, _ := strconv.ParseFloat(n, 64)
		return f
	}
	return 0
}
