package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"time"

	"qqfarm-bot/internal/levelup"
)

const levelupPath = "/levelup"

type levelupAPI struct{ ipc *IPC }

func (a levelupAPI) Call(ctx context.Context, action string, params levelup.Object) (any, error) {
	if !levelup.SupportsAction(action) {
		return nil, errors.New("ACTION_NOT_DOCUMENTED")
	}
	timeout := 30 * time.Second
	if action == "level_task_management" && params["operation"] == "run" {
		timeout = levelup.TaskRunTimeout
	}
	data, err := a.ipc.callWithTimeout(ctx, action, params, timeout)
	if err == nil {
		return data, nil
	}
	var rejected *ipcActionError
	if !errors.As(err, &rejected) {
		return nil, &levelup.RemoteError{Code: "IPC_RESULT_UNKNOWN", Uncertain: true}
	}
	result := rejected.result
	code, status := levelup.Str(result["code"]), levelup.Str(result["status"])
	if code == "" {
		code = status
	}
	if code == "" {
		code = "REMOTE_REJECTED"
	}
	return nil, &levelup.RemoteError{
		Code: code, Status: status,
		RequiredLevel: levelup.Int(result["requiredLevel"]),
		CurrentLevel:  levelup.Int(result["currentLevel"]),
		Uncertain:     levelup.Bool(result["uncertain"]),
	}
}

const levelupEventWorkers = 8

type levelupService struct {
	admin   *levelup.AdminWeb
	engine  *levelup.Engine
	events  [levelupEventWorkers]chan levelup.Object
	dropped atomic.Uint64
}

func startLevelup(ctx context.Context, dataDir string, ipc *IPC) (*levelupService, error) {
	if dataDir == "" {
		return nil, errors.New("未分配持久数据目录")
	}
	dir := filepath.Join(dataDir, "levelup")
	configPath := filepath.Join(dir, "config.json")
	config := levelup.Config{SessionMinutes: 15, QuickLogin: true}
	if raw, err := os.ReadFile(configPath); err == nil {
		if err := json.Unmarshal(raw, &config); err != nil {
			return nil, errors.New("等级机器人配置无效")
		}
	} else if !os.IsNotExist(err) {
		return nil, errors.New("无法读取等级机器人配置")
	}
	if err := levelup.ValidateConfig(config, true); err != nil {
		return nil, err
	}
	store, err := levelup.OpenStore(dir)
	if err != nil {
		return nil, errors.New("无法打开等级机器人持久状态")
	}
	engine := levelup.NewEngine(ctx, levelupAPI{ipc: ipc}, store, config)
	if err := store.ResumeRepairChecks(); err != nil {
		return nil, errors.New("无法恢复补挂核实记录，请检查持久目录权限")
	}
	go func() {
		ticker := time.NewTicker(30 * time.Second)
		defer ticker.Stop()
		for {
			if err := engine.ReconcileRepairs(""); err != nil && ctx.Err() == nil {
				logf("等级补挂核实暂未完成")
			}
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
		}
	}()
	svc := &levelupService{admin: levelup.NewAdminWeb(engine, configPath), engine: engine}
	for i := range svc.events {
		events := make(chan levelup.Object, 16)
		svc.events[i] = events
		go func() {
			for {
				select {
				case <-ctx.Done():
					return
				case event := <-events:
					engine.Handle(event)
				}
			}
		}()
	}
	go func() {
		ticker := time.NewTicker(30 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				engine.Sweep()
				if dropped := svc.dropped.Swap(0); dropped > 0 {
					logf("等级机器人消息队列已满，过去 30 秒跳过 %d 条消息", dropped)
				}
			}
		}
	}()
	return svc, nil
}

func (s *levelupService) enqueue(event levelup.Object) {
	if s == nil {
		return
	}
	sender, accepted := s.engine.EventSender(event)
	if !accepted {
		return
	}
	// Sharding preserves the arrival order of messages from one friend.
	// Writes stay nonblocking on the IPC reader, including when a worker is busy.
	select {
	case s.events[sender%levelupEventWorkers] <- event:
	default:
		s.dropped.Add(1)
	}
}

func (a *Admin) levelupAvailable() bool { return a.levelup != nil && a.token != "" }

func (a *Admin) serveLevelup(w http.ResponseWriter, r *http.Request, managed bool) bool {
	if r.URL.Path != levelupPath && !strings.HasPrefix(r.URL.Path, levelupPath+"/") {
		return false
	}
	if !managed || !a.levelupAvailable() || !a.allowed(r) {
		w.Header().Set("Cache-Control", "no-store")
		http.Error(w, "请从萌卡后台打开等级机器人管理页", http.StatusForbidden)
		return true
	}
	switch r.URL.Path {
	case levelupPath, levelupPath + "/", levelupPath + "/index.html":
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			w.WriteHeader(http.StatusMethodNotAllowed)
			return true
		}
		location := "../?tab=levelup"
		if r.URL.Path == levelupPath {
			location = "./?tab=levelup"
		}
		// Keep bookmarks under the current framework proxy prefix.
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Location", location)
		w.WriteHeader(http.StatusTemporaryRedirect)
		return true
	}
	http.StripPrefix(levelupPath, a.levelup.admin).ServeHTTP(w, r)
	return true
}
