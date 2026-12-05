package levelup

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"time"
)

type AccountPlan struct {
	QQ       int64    `json:"qq"`
	PID      *int64   `json:"protocol_id"`
	Tasks    []string `json:"tasks"`
	Enabled  bool     `json:"schedule_enabled"`
	Time     string   `json:"schedule_time"`
	PC       *int64   `json:"pc_protocol_id"`
	Revision string   `json:"revision"`
	Save     bool     `json:"save"`
}

func planRevision(settings Object) string {
	raw, _ := json.Marshal(settings)
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

func (e *Engine) AccountPlan(input AccountPlan) (Object, error) {
	if input.QQ < 10000 || input.PID == nil || *input.PID < 0 {
		return nil, errors.New("请选择明确的 NT Pad 账号")
	}
	e.planMu.Lock()
	defer e.planMu.Unlock()
	d, err := e.dir()
	if err != nil {
		return nil, err
	}
	b, err := findConfiguredBot(d, input.QQ, "pad", input.PID)
	if err != nil {
		return nil, err
	}
	if b == nil || b.NT != 1 {
		return nil, errors.New("未找到该 NT Pad 实例")
	}
	settings, supported, selected, err := e.settings(input.QQ, *input.PID)
	if err != nil {
		return nil, err
	}
	if input.Save {
		if input.Revision == "" || input.Revision != planRevision(settings) {
			return nil, ErrConfigChanged
		}
		if _, err := time.Parse("15:04", input.Time); err != nil || len(input.Time) != 5 {
			return nil, errors.New("执行时间须为上海时间 HH:mm")
		}
		if len(input.Tasks) > maxRepairTasks {
			return nil, errors.New("项目数量超限")
		}
		seen := map[string]bool{}
		for _, task := range input.Tasks {
			if !includes(supported, task) || seen[task] {
				return nil, errors.New("项目已变化或重复，请重新读取计划")
			}
			seen[task] = true
		}
		if input.PC != nil {
			if *input.PC < 0 {
				return nil, errors.New("Linux 协议 ID 无效")
			}
			pc, err := findConfiguredBot(d, input.QQ, "linux", input.PC)
			if err != nil {
				return nil, err
			}
			if pc == nil || pc.NT != 1 {
				return nil, errors.New("请选择同号已关联的 Linux 实例")
			}
		}
		if includes(input.Tasks, pcOnlineTask) && input.PC == nil {
			return nil, errors.New("电脑在线项目需要明确选择同号 Linux 实例")
		}
		p := selector(input.QQ, *input.PID)
		p["operation"] = "settings"
		p["tasks"] = input.Tasks
		if input.Tasks == nil {
			p["tasks"] = []string{}
		}
		p["schedule_enabled"] = input.Enabled
		p["schedule_time"] = input.Time
		if input.PC != nil {
			p["pc_protocol_id"] = *input.PC
		}
		// An explicit plan, including no tasks, supersedes first-login defaults.
		// Persist that intent before the remote write so a lost response cannot
		// cause initialization to silently re-enable all tasks after restart.
		owner := key(input.QQ, *input.PID)
		if e.Store.initializationPending(owner) {
			if err := e.Store.Update(func(st *State) error { delete(st.Initialized, owner); return nil }); err != nil {
				return nil, errors.New("无法保存计划初始化状态，请检查持久目录权限")
			}
		}
		value, err := Call(e.API, "level_task_management", p)
		if err != nil {
			return nil, err
		}
		settings, supported, selected, err = taskSettings(value)
		if err != nil {
			return nil, err
		}
	}
	linux := []Object{}
	for _, b := range d.Bots {
		if b.QQ == input.QQ && b.Kind == "linux" && b.NT == 1 {
			linux = append(linux, Object{"id": b.PID, "online": b.Status == 1})
		}
	}
	return Object{"settings": settings, "supported_tasks": supported, "selected_tasks": selected, "revision": planRevision(settings), "linux": linux}, nil
}

func (a *AdminWeb) plan(w http.ResponseWriter, r *http.Request) {
	if !a.authorizeWrite(w, r) {
		return
	}
	var input AccountPlan
	if !a.body(w, r, &input) {
		return
	}
	result, err := a.Engine.AccountPlan(input)
	if err != nil {
		status := 400
		if errors.Is(err, ErrConfigChanged) {
			status = 409
		}
		a.fail(w, status, FriendlyPlanError(err))
		return
	}
	a.write(w, 200, result)
}
func FriendlyPlanError(err error) string {
	if _, ok := err.(*RemoteError); ok {
		return Friendly(err)
	}
	return err.Error()
}
