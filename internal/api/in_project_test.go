package api

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/anchoo2kewl/buildme/internal/models"
	"github.com/anchoo2kewl/buildme/internal/store"
	"github.com/go-chi/chi/v5"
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
	provider := &models.CIProvider{ProjectID: projects[1].ID, ProviderType: "github", DisplayName: "b"}
	channel := &models.NotificationChannel{ProjectID: projects[1].ID, ChannelType: "webhook", Config: "{}", EventFilter: "all"}
	if err := db.CreateCIProvider(ctx, provider); err != nil {
		t.Fatal(err)
	}
	if err := db.CreateNotificationChannel(ctx, channel); err != nil {
		t.Fatal(err)
	}
	providers, channels := &ProviderHandler{store: db}, &ChannelHandler{store: db}
	call := func(project int64, path string) int {
		r := chi.NewRouter()
		r.Use(func(next http.Handler) http.Handler {
			return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), ctxProjectID, project)))
			})
		})
		r.With(providers.InProject).Delete("/providers/{providerId}", providers.Delete)
		r.With(channels.InProject).Delete("/channels/{channelId}", channels.Delete)
		w := httptest.NewRecorder()
		r.ServeHTTP(w, httptest.NewRequest(http.MethodDelete, path, nil))
		return w.Code
	}
	for _, path := range []string{fmt.Sprintf("/providers/%d", provider.ID), fmt.Sprintf("/channels/%d", channel.ID)} {
		if code := call(projects[0].ID, path); code != http.StatusNotFound {
			t.Errorf("%s from another project: %d", path, code)
		}
		if code := call(projects[1].ID, path); code != http.StatusOK {
			t.Errorf("%s from its own project: %d", path, code)
		}
	}
}
