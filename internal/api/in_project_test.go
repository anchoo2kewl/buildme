package api

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/anchoo2kewl/buildme/internal/auth"
	"github.com/anchoo2kewl/buildme/internal/config"
	"github.com/anchoo2kewl/buildme/internal/models"
	"github.com/anchoo2kewl/buildme/internal/notify"
	"github.com/anchoo2kewl/buildme/internal/provider"
	"github.com/anchoo2kewl/buildme/internal/store"
	"github.com/anchoo2kewl/buildme/internal/ws"
)

func TestOtherProjectsAreRefused(t *testing.T) {
	db, err := store.NewSQLite(filepath.Join(t.TempDir(), "t.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	ctx := context.Background()
	projects := []*models.Project{{Name: "a", Slug: "a"}, {Name: "b", Slug: "b"}}
	for _, p := range projects {
		if err := db.CreateProject(ctx, p); err != nil {
			t.Fatal(err)
		}
	}
	ci := &models.CIProvider{ProjectID: projects[1].ID, ProviderType: "github", DisplayName: "b"}
	channel := &models.NotificationChannel{ProjectID: projects[1].ID, ChannelType: "webhook", Config: "{}", EventFilter: "all"}
	if err := db.CreateCIProvider(ctx, ci); err != nil {
		t.Fatal(err)
	}
	if err := db.CreateNotificationChannel(ctx, channel); err != nil {
		t.Fatal(err)
	}
	build := &models.Build{ProjectID: projects[1].ID, ProviderID: ci.ID, ExternalID: "1", Status: "success"}
	if _, err := db.UpsertBuild(ctx, build); err != nil {
		t.Fatal(err)
	}
	admin := &models.User{Email: "admin@example.com", PasswordHash: "x", DisplayName: "Admin"}
	if err := db.CreateUser(ctx, admin); err != nil {
		t.Fatal(err)
	}
	for _, p := range projects {
		if err := db.AddProjectMember(ctx, &models.ProjectMember{ProjectID: p.ID, UserID: admin.ID, Role: models.RoleAdmin}); err != nil {
			t.Fatal(err)
		}
	}
	cfg := &config.Config{JWTSecret: "test"}
	token, err := auth.GenerateToken(admin.ID, cfg.JWTSecret, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	router := NewRouter(db, cfg, ws.NewHub(), provider.NewRegistry(), notify.NewDispatcher(db, cfg))
	call := func(method string, project int64, path string) int {
		r := httptest.NewRequest(method, fmt.Sprintf("/api/projects/%d%s", project, path), strings.NewReader("{}"))
		r.Header.Set("Authorization", "Bearer "+token)
		w := httptest.NewRecorder()
		router.ServeHTTP(w, r)
		return w.Code
	}
	source, target := fmt.Sprintf("/providers/%d", ci.ID), fmt.Sprintf("/channels/%d", channel.ID)
	run := fmt.Sprintf("/builds/%d", build.ID)
	if code := call("GET", projects[1].ID, run); code != http.StatusOK {
		t.Errorf("GET %s from its own project: %d", run, code)
	}
	for _, c := range [][2]string{{"GET", run}, {"POST", run + "/retrigger"}, {"POST", run + "/cancel"}, {"PUT", source}, {"POST", source + "/test"}, {"POST", source + "/sync"}, {"DELETE", source},
		{"PUT", target}, {"POST", target + "/test"}, {"DELETE", target}} {
		if code := call(c[0], projects[0].ID, c[1]); code != http.StatusNotFound {
			t.Errorf("%s %s from another project: %d", c[0], c[1], code)
		}
	}
	for _, path := range []string{source, target} {
		if code := call("DELETE", projects[1].ID, path); code != http.StatusOK {
			t.Errorf("DELETE %s from its own project: %d", path, code)
		}
	}
}
