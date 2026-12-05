package levelup

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"sort"
	"time"
)

type RepairResult struct {
	Task   string `json:"task"`
	Status string `json:"status"`
	Error  string `json:"error,omitempty"`
}

// No credentials or message bodies are retained in the task journal.
type RepairRecord struct {
	ID            string         `json:"id"`
	QQ            int64          `json:"self_id"`
	PID           int64          `json:"protocol_id"`
	Tasks         []string       `json:"tasks"`
	Status        string         `json:"status"`
	Results       []RepairResult `json:"results"`
	CreatedAt     int64          `json:"created_at"`
	RequestedAt   int64          `json:"requested_at,omitempty"`
	UpdatedAt     int64          `json:"updated_at"`
	FinishedAt    int64          `json:"finished_at,omitempty"`
	PreviousStart string         `json:"previous_start,omitempty"`
	NextCheck     int64          `json:"next_check,omitempty"`
	Checks        int            `json:"checks"`
	Error         string         `json:"error,omitempty"`
}

func (r RepairRecord) Active() bool {
	return r.Status == "running" || r.Status == "reconciling" || r.Status == "unconfirmed"
}

func (s *Store) Repairs() []RepairRecord {
	s.mu.Lock()
	rows := make([]RepairRecord, 0, len(s.state.Repairs))
	for _, r := range s.state.Repairs {
		r.Tasks = append([]string(nil), r.Tasks...)
		r.Results = append([]RepairResult(nil), r.Results...)
		rows = append(rows, r)
	}
	s.mu.Unlock()
	sort.Slice(rows, func(i, j int) bool { return rows[i].CreatedAt > rows[j].CreatedAt })
	return rows
}

func (s *Store) beginRepair(qq, pid int64, tasks []string, previous string, started time.Time) (RepairRecord, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return RepairRecord{}, err
	}
	r := RepairRecord{ID: "level-" + hex.EncodeToString(b[:]), QQ: qq, PID: pid, Tasks: tasks, Status: "running",
		CreatedAt: started.UnixMilli(), UpdatedAt: started.UnixMilli(), PreviousStart: previous, NextCheck: started.Add(TaskRunTimeout).UnixMilli()}
	err := s.Update(func(st *State) error {
		if st.Repairs == nil {
			st.Repairs = map[string]RepairRecord{}
		}
		if len(st.Repairs) >= 1000 {
			var oldest string
			for id, row := range st.Repairs {
				if !row.Active() && (oldest == "" || row.CreatedAt < st.Repairs[oldest].CreatedAt) {
					oldest = id
				}
			}
			if oldest == "" {
				return errors.New("补挂记录已满，请先核实待确认任务")
			}
			delete(st.Repairs, oldest)
		}
		st.Repairs[r.ID] = r
		return nil
	})
	return r, err
}

func (s *Store) updateRepair(id string, fn func(*RepairRecord) error) error {
	return s.Update(func(st *State) error {
		r, ok := st.Repairs[id]
		if !ok {
			return errors.New("补挂记录不存在")
		}
		// A delayed query or run response must not reopen a settled record.
		if !r.Active() {
			return nil
		}
		if err := fn(&r); err != nil {
			return err
		}
		r.UpdatedAt = max(time.Now().UnixMilli(), r.UpdatedAt+1)
		st.Repairs[id] = r
		if !r.Active() {
			delete(st.PendingRepair, key(r.QQ, r.PID))
			st.LastBatch[key(r.QQ, r.PID)] = time.Now().Unix()
		}
		return nil
	})
}

func (s *Store) settleRepair(id string, state Object, err error) error {
	return s.updateRepair(id, func(r *RepairRecord) error {
		r.FinishedAt = time.Now().UnixMilli()
		r.NextCheck = 0
		r.Status = "succeeded"
		r.Error = ""
		r.Results = []RepairResult{}
		if err != nil {
			r.Status = "failed"
			r.Error = Friendly(err)
			return nil
		}
		rows := map[string]Object{}
		duplicates := map[string]bool{}
		for _, item := range Arr(state["results"]) {
			row := Obj(item)
			name := Str(row["task"])
			if _, exists := rows[name]; exists {
				duplicates[name] = true
			}
			rows[name] = row
		}
		unconfirmed := false
		for _, task := range r.Tasks {
			row := rows[task]
			status := Str(row["status"])
			success, _ := row["success"].(bool)
			if status == "" || status == "confirmed" && !success || duplicates[task] {
				status = "unconfirmed"
			}
			if status != "confirmed" {
				r.Status = "failed"
				if status != "failed" && status != "skipped" && status != "unavailable" && status != "ineligible" {
					unconfirmed = true
				}
			}
			message := ""
			// Do not store raw remote errors: they may contain account credentials.
			if status != "confirmed" {
				message = "未确认完成，请核对框架任务记录"
			}
			r.Results = append(r.Results, RepairResult{Task: task, Status: status, Error: message})
		}
		if unconfirmed {
			r.FinishedAt = 0
			scheduleRepairCheck(r)
		}
		return nil
	})
}

func (s *Store) deferRepair(id string) error {
	return s.updateRepair(id, func(r *RepairRecord) error {
		scheduleRepairCheck(r)
		return nil
	})
}

func scheduleRepairCheck(r *RepairRecord) {
	r.Status = "reconciling"
	r.Checks++
	delay := time.Duration(min(r.Checks, 10)) * 30 * time.Second
	r.NextCheck = time.Now().Add(delay).UnixMilli()
	if time.Since(time.UnixMilli(r.CreatedAt)) > 24*time.Hour {
		r.Status = "unconfirmed"
		r.NextCheck = 0
		r.Error = "持续查询仍未确认，请核对框架后手动结束记录"
	}
}

func (r RepairRecord) submittedAt() int64 {
	if r.RequestedAt != 0 {
		return r.RequestedAt
	}
	return r.CreatedAt
}

// Reconciliation only reads status. It never replays a run, including after restart.
func (e *Engine) ReconcileRepairs(forceID string) error {
	if !e.reconcileMu.TryLock() {
		if forceID != "" {
			return errors.New("正在核实补挂结果，请稍后刷新任务中心")
		}
		return nil
	}
	defer e.reconcileMu.Unlock()
	for _, r := range e.Store.Repairs() {
		if !r.Active() || forceID != "" && r.ID != forceID {
			continue
		}
		if forceID == "" && (r.NextCheck == 0 || r.NextCheck > time.Now().UnixMilli()) {
			continue
		}
		p := selector(r.QQ, r.PID)
		p["operation"] = "status"
		ctx, cancel := context.WithTimeout(e.ctx, 20*time.Second)
		value, err := e.API.Call(ctx, "level_task_management", p)
		cancel()
		if e.ctx.Err() != nil {
			return e.ctx.Err()
		}
		state := Obj(value)
		at, _ := time.Parse(time.RFC3339Nano, Str(state["started_at"]))
		terminal := Str(state["status"]) == "completed" || Str(state["status"]) == "failed"
		// Upper bound also prevents a later run of the same task list being mistaken for this run.
		start := time.UnixMilli(r.submittedAt()).Truncate(time.Second)
		matched := !at.Before(start) && at.Before(start.Add(time.Minute)) && Str(state["started_at"]) != r.PreviousStart
		if err == nil && terminal && matched && repairResultsMatch(r.Tasks, state) {
			if err = e.Store.settleRepair(r.ID, state, nil); err != nil {
				return err
			}
		} else if err = e.Store.deferRepair(r.ID); err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) ResolveRepair(id string) error {
	return s.updateRepair(id, func(r *RepairRecord) error {
		if time.Since(time.UnixMilli(r.submittedAt())) < repairPendingWindow {
			return errors.New("远端任务仍可能执行，请稍后核实")
		}
		r.Status = "interrupted"
		r.FinishedAt = time.Now().UnixMilli()
		r.NextCheck = 0
		r.Error = "管理员已核对并结束待确认记录；未重新执行远端任务"
		return nil
	})
}

func (s *Store) ResumeRepairChecks() error {
	if len(s.Repairs()) == 0 {
		return nil
	}
	return s.Update(func(st *State) error {
		for id, r := range st.Repairs {
			if r.Active() && r.Status != "unconfirmed" {
				r.Status = "reconciling"
				r.NextCheck = time.Now().UnixMilli()
				st.Repairs[id] = r
			}
		}
		return nil
	})
}

func (s *Store) ClearRepairs() (int, error) {
	n := 0
	err := s.Update(func(st *State) error {
		for id, r := range st.Repairs {
			if !r.Active() {
				delete(st.Repairs, id)
				n++
			}
		}
		return nil
	})
	return n, err
}
