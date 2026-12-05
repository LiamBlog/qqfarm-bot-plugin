package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

func seedClearTasks(t *testing.T, b *Bridge) {
	t.Helper()
	b.ops.Record(Bot{SelfID: 10001, ProtocolID: 0}, 0, nil, nil)
	if err := b.ops.SetRouting(Routing{Groups: map[string][]string{"daily": {"http://a.test"}}}); err != nil {
		t.Fatal(err)
	}
	b.ops.mu.Lock()
	for _, status := range []string{"succeeded", "skipped", "failed", "cancelled", "interrupted", "queued", "running", "retry_wait", "unknown"} {
		b.ops.tasks = append(b.ops.tasks, &PushTask{ID: status, SelfID: 10001, ProtocolID: 0, Status: status, NextAt: 123, cancel: make(chan struct{})})
	}
	b.ops.mu.Unlock()
	if err := b.ops.save(); err != nil {
		t.Fatal(err)
	}
}

func TestClearTasksPreservesActiveAndOtherData(t *testing.T) {
	b := opsTestBridge(t)
	seedClearTasks(t, b)
	beforeStats, beforeHistory, beforeRouting := b.ops.Stats(), b.History(100), b.ops.Routing()
	beforeRevision := b.ops.Summary()["revision"].(uint64)
	if b.ops.Summary()["clearable"] != 5 {
		t.Fatal("wrong clearable count", b.ops.Summary())
	}
	removed, err := b.ops.ClearTasks()
	if err != nil || removed != 5 {
		t.Fatalf("removed=%d err=%v", removed, err)
	}
	for _, task := range b.ops.tasks {
		if taskFinished(task.Status) {
			t.Fatalf("finished task retained: %+v", task)
		}
		select {
		case <-task.cancel:
			t.Fatalf("task was cancelled: %s", task.ID)
		default:
		}
	}
	summary := b.ops.Summary()
	if summary["total"] != 4 || summary["active"] != 3 || summary["failed"] != 0 || summary["clearable"] != 0 || summary["revision"].(uint64) <= beforeRevision {
		t.Fatalf("wrong summary: %+v", summary)
	}
	if !reflect.DeepEqual(beforeStats, b.ops.Stats()) || !reflect.DeepEqual(beforeHistory, b.History(100)) || !reflect.DeepEqual(beforeRouting, b.ops.Routing()) {
		t.Fatal("clearing task logs changed counters, history or routing")
	}
	afterTasks := b.ops.Tasks()
	if removed, err = b.ops.ClearTasks(); err != nil || removed != 0 || !reflect.DeepEqual(afterTasks, b.ops.Tasks()) || !reflect.DeepEqual(summary, b.ops.Summary()) {
		t.Fatalf("second clear must be a no-op: removed=%d err=%v", removed, err)
	}
	reloaded := newBridge(b.cfg, b.ipc, b.dataDir)
	tasks := reloaded.ops.Tasks()
	if len(tasks) != 4 {
		t.Fatalf("cleared logs returned after restart: %+v", tasks)
	}
	for _, task := range tasks {
		if task.ID != "queued" && task.ID != "running" && task.ID != "retry_wait" && task.ID != "unknown" {
			t.Fatalf("deleted log returned: %+v", task)
		}
	}
	if !reflect.DeepEqual(beforeStats, reloaded.ops.Stats()) || !reflect.DeepEqual(beforeRouting, reloaded.ops.Routing()) {
		t.Fatal("retained data lost after restart")
	}
}

func TestClearTasksWriteFailureKeepsMemoryAndDisk(t *testing.T) {
	b := opsTestBridge(t)
	seedClearTasks(t, b)
	diskPath := b.ops.path
	beforeDisk, err := os.ReadFile(diskPath)
	if err != nil {
		t.Fatal(err)
	}
	beforeTasks, beforeSummary := b.ops.Tasks(), b.ops.Summary()
	// A missing parent produces a deterministic write error even when tests run as root.
	b.ops.path = filepath.Join(b.dataDir, "missing", "operations.json")
	if removed, err := b.ops.ClearTasks(); err == nil || removed != 0 {
		t.Fatalf("removed=%d err=%v", removed, err)
	}
	if !reflect.DeepEqual(beforeTasks, b.ops.Tasks()) || !reflect.DeepEqual(beforeSummary, b.ops.Summary()) {
		t.Fatal("failed clear changed in-memory logs or revision")
	}
	afterDisk, err := os.ReadFile(diskPath)
	if err != nil || string(beforeDisk) != string(afterDisk) {
		t.Fatal("failed clear changed saved data", err)
	}
}

func TestClearTasksWhileWorkersAreWaiting(t *testing.T) {
	b := opsTestBridge(t)
	b.ops.mu.Lock()
	b.ops.tasks = append(b.ops.tasks, &PushTask{ID: "old-log", Status: "succeeded"})
	b.ops.mu.Unlock()
	id, err := b.ops.Enqueue(Bot{SelfID: 10001, ProtocolID: 0}, "http://a.test", "manual", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = b.ops.Cancel(id); b.ops.workers.Wait() })
	if removed, err := b.ops.ClearTasks(); err != nil || removed != 1 {
		t.Fatalf("removed=%d err=%v", removed, err)
	}
	tasks := b.ops.Tasks()
	// The worker may already have entered its timed wait when the clear finishes.
	if len(tasks) != 1 || tasks[0].ID != id || (tasks[0].Status != "queued" && tasks[0].Status != "retry_wait") {
		t.Fatalf("active worker removed: %+v", tasks)
	}
	if err := b.ops.Cancel(id); err != nil {
		t.Fatal("retained worker cannot be cancelled", err)
	}
	b.ops.workers.Wait()
	if removed, err := b.ops.ClearTasks(); err != nil || removed != 1 || len(b.ops.Tasks()) != 0 {
		t.Fatalf("cancelled log cannot be cleared: removed=%d err=%v", removed, err)
	}
}

func TestClearTasksConcurrentCompletion(t *testing.T) {
	b := opsTestBridge(t)
	var workers sync.WaitGroup
	for i := 0; i < 20; i++ {
		task := &PushTask{ID: string(rune('a' + i)), Status: "running", cancel: make(chan struct{})}
		b.ops.mu.Lock()
		b.ops.tasks = append(b.ops.tasks, task)
		b.ops.mu.Unlock()
		workers.Add(1)
		go func() { defer workers.Done(); b.ops.setTask(task, "succeeded", "done", "", 0) }()
	}
	for i := 0; i < 5; i++ {
		if _, err := b.ops.ClearTasks(); err != nil {
			t.Fatal(err)
		}
	}
	workers.Wait()
	if _, err := b.ops.ClearTasks(); err != nil {
		t.Fatal(err)
	}
	if len(b.ops.Tasks()) != 0 {
		t.Fatal("finished logs still present", b.ops.Tasks())
	}
	if len(newBridge(b.cfg, b.ipc, b.dataDir).ops.Tasks()) != 0 {
		t.Fatal("worker persistence resurrected deleted logs")
	}
}

func TestAdminClearTasksGateAndResult(t *testing.T) {
	for _, tc := range []struct {
		name, method, body, token, origin string
		status                            int
		writeFailure                      bool
	}{
		{name: "missing token", method: http.MethodPost, body: "{}", origin: "https://mk.example", status: http.StatusForbidden},
		{name: "wrong origin", method: http.MethodPost, body: "{}", token: "test-token", origin: "https://evil.example", status: http.StatusForbidden},
		{name: "GET rejected", method: http.MethodGet, token: "test-token", origin: "https://mk.example", status: http.StatusMethodNotAllowed},
		{name: "DELETE rejected", method: http.MethodDelete, token: "test-token", origin: "https://mk.example", status: http.StatusMethodNotAllowed},
		{name: "invalid JSON", method: http.MethodPost, body: "{", token: "test-token", origin: "https://mk.example", status: http.StatusBadRequest},
		{name: "write failure", method: http.MethodPost, body: "{}", token: "test-token", origin: "https://mk.example", status: http.StatusInternalServerError, writeFailure: true},
		{name: "clear finished", method: http.MethodPost, body: "{}", token: "test-token", origin: "https://mk.example", status: http.StatusOK},
	} {
		t.Run(tc.name, func(t *testing.T) {
			b := opsTestBridge(t)
			seedClearTasks(t, b)
			a := newAdmin(b.cfg, b, b.dataDir)
			a.token = "test-token"
			a.origin = "https://mk.example"
			if tc.writeFailure {
				b.ops.path = filepath.Join(b.dataDir, "missing", "operations.json")
			}
			req := httptest.NewRequest(tc.method, "/api/tasks/clear", strings.NewReader(tc.body))
			req.Header.Set("x-mengka-managed-token", tc.token)
			req.Header.Set("Origin", tc.origin)
			rec := httptest.NewRecorder()
			a.handler(rec, req)
			if rec.Code != tc.status {
				t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
			}
			if tc.status != http.StatusOK {
				if len(b.ops.Tasks()) != 9 {
					t.Fatal("rejected request removed logs")
				}
				return
			}
			var result struct {
				OK      bool                                   `json:"ok"`
				Removed int                                    `json:"removed"`
				Tasks   []PushTask                             `json:"tasks"`
				Summary struct{ Active, Total, Clearable int } `json:"task_summary"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil {
				t.Fatal(err)
			}
			if !result.OK || result.Removed != 5 || len(result.Tasks) != 4 || result.Summary.Active != 3 || result.Summary.Total != 4 || result.Summary.Clearable != 0 {
				t.Fatalf("unexpected clear response: %s", rec.Body.String())
			}
		})
	}
}
