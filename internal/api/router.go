package api

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/anchoo2kewl/buildme/internal/config"
	"github.com/anchoo2kewl/buildme/internal/models"
	"github.com/anchoo2kewl/buildme/internal/notify"
	"github.com/anchoo2kewl/buildme/internal/provider"
	"github.com/anchoo2kewl/buildme/internal/store"
	"github.com/anchoo2kewl/buildme/internal/ws"
	"github.com/go-chi/chi/v5"
	"github.com/go-chi/chi/v5/middleware"
	"github.com/go-chi/cors"
)

func NewRouter(s store.Store, cfg *config.Config, hub *ws.Hub, registry *provider.Registry, dispatcher *notify.Dispatcher) http.Handler {
	r := chi.NewRouter()

	r.Use(middleware.Logger)
	r.Use(middleware.Recoverer)
	r.Use(middleware.RealIP)
	r.Use(cors.Handler(cors.Options{
		AllowedOrigins:   []string{"*"},
		AllowedMethods:   []string{"GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"},
		AllowedHeaders:   []string{"Accept", "Authorization", "Content-Type", "X-Host-Key"},
		ExposedHeaders:   []string{"Link"},
		AllowCredentials: true,
		MaxAge:           300,
	}))

	authH := &AuthHandler{store: s, cfg: cfg}
	projectH := &ProjectHandler{store: s}
	providerH := &ProviderHandler{store: s, registry: registry}
	buildH := &BuildHandler{store: s}
	memberH := &MemberHandler{store: s, cfg: cfg}
	channelH := &ChannelHandler{store: s}
	wsH := &WSHandler{hub: hub}
	syncH := &SyncHandler{store: s, cfg: cfg, client: &http.Client{Timeout: 30 * time.Second}, dispatcher: dispatcher}
	apikeyH := &APIKeyHandler{store: s}
	adminH := &AdminHandler{store: s}
	vsnapH := &VersionSnapshotHandler{store: s}
	metricH := &MetricHandler{store: s}
	hostH := &HostHandler{store: s}
	groupH := &GroupHandler{store: s}

	// Health + version
	r.Get("/health", func(w http.ResponseWriter, r *http.Request) {
		jsonResp(w, http.StatusOK, map[string]string{"status": "ok"})
	})
	r.Get("/api/version", versionHandler(cfg))

	// Public auth routes
	r.Post("/api/auth/signup", authH.Signup)
	r.Post("/api/auth/login", authH.Login)
	r.Get("/api/auth/github", authH.GitHubRedirect)
	r.Get("/api/auth/github/callback", authH.GitHubCallback)
	r.Get("/api/auth/invite-lookup", authH.InviteLookup)

	// Webhook ingestion (public, verified by signature)
	r.Post("/api/webhooks/ingest/{providerType}", func(w http.ResponseWriter, r *http.Request) {
		wh := &WebhookHandler{store: s, registry: registry}
		wh.Ingest(w, r)
	})

	// Host agent heartbeat (public, auth via X-Host-Key header)
	r.Post("/api/host-agent/heartbeat", hostH.AgentHeartbeat)

	// Authenticated routes
	r.Group(func(r chi.Router) {
		r.Use(JWTAuth(cfg.JWTSecret, s))

		r.Get("/api/me", authH.Me)
		r.Post("/api/me/password", authH.ChangePassword)
		r.Get("/api/ws", wsH.Upgrade)

		// Invites
		r.Post("/api/invites", authH.CreateInvite)
		r.Get("/api/invites", authH.ListInvites)

		// API Keys
		r.Get("/api/api-keys", apikeyH.List)
		r.Post("/api/api-keys", apikeyH.Create)
		r.Delete("/api/api-keys/{keyId}", apikeyH.Delete)

		// Hosts
		r.Get("/api/hosts", hostH.List)
		r.Post("/api/hosts", hostH.Create)
		r.Get("/api/hosts/{hostId}", hostH.Get)
		r.Put("/api/hosts/{hostId}", hostH.Update)
		r.Delete("/api/hosts/{hostId}", hostH.Delete)
		r.Post("/api/hosts/{hostId}/link", hostH.LinkProject)
		r.Delete("/api/hosts/{hostId}/projects/{projectId}", hostH.UnlinkProject)
		r.Get("/api/hosts/{hostId}/metrics", hostH.ListMetrics)

		// Runners (all CI providers across projects)
		r.Get("/api/runners", providerH.ListAll)

		// Project Groups
		r.Get("/api/groups", groupH.List)
		r.Post("/api/groups", groupH.Create)
		r.Get("/api/groups/{groupId}", groupH.Get)
		r.Get("/api/groups/slug/{slug}", groupH.GetBySlug)
		r.Put("/api/groups/{groupId}", groupH.Update)
		r.Delete("/api/groups/{groupId}", groupH.Delete)
		r.Put("/api/projects/{projectId}/group", groupH.AssignProject)

		// Group Members
		r.Get("/api/groups/{groupId}/members", groupH.ListMembers)
		r.Post("/api/groups/{groupId}/members", groupH.AddMember)
		r.Patch("/api/groups/{groupId}/members/{memberId}/role", groupH.UpdateMemberRole)
		r.Delete("/api/groups/{groupId}/members/{memberId}", groupH.RemoveMember)

		// Dashboard + Sync + Drift
		r.Get("/api/dashboard", syncH.Dashboard)
		r.Post("/api/sync", syncH.SyncAll)
		r.Get("/api/drift", syncH.DriftCheck)

		// Version snapshots
		r.Get("/api/version-overview", vsnapH.VersionOverview)

		// Incidents (all projects)
		r.Get("/api/incidents", metricH.ListIncidents)
		r.Patch("/api/incidents/{incidentId}/ignore", metricH.IgnoreIncident)

		// Admin settings (super admin only)
		r.Get("/api/admin/email-settings", adminH.GetEmailSettings)
		r.Put("/api/admin/email-settings", adminH.UpdateEmailSettings)
		r.Post("/api/admin/test-email", adminH.TestEmail)
		r.Get("/api/admin/users", adminH.ListUsers)
		r.Patch("/api/admin/users/{userId}/super-admin", adminH.ToggleSuperAdmin)
		r.Get("/api/admin/system-info", adminH.GetSystemInfo)

		// Projects (user-level)
		r.Get("/api/projects", projectH.List)
		r.Post("/api/projects", projectH.Create)

		// Project-scoped routes
		r.Route("/api/projects/{projectId}", func(r chi.Router) {
			r.Use(ProjectAccess(s))

			r.Get("/", projectH.Get)
			r.Group(func(r chi.Router) {
				r.Use(RequireRole(models.RoleAdmin))
				r.Put("/", projectH.Update)
			})
			r.Group(func(r chi.Router) {
				r.Use(RequireRole(models.RoleOwner))
				r.Delete("/", projectH.Delete)
			})

			// Version snapshots (viewer+)
			r.Get("/version-snapshots", vsnapH.VersionSnapshots)

			// Metrics + Incidents (viewer+)
			r.Get("/metrics", metricH.ListMetrics)
			r.Get("/incidents", metricH.ListProjectIncidents)

			// Host for environment (viewer+)
			r.Get("/hosts", hostH.ListProjectHosts)

			// Builds (viewer+)
			r.Get("/builds", buildH.List)
			r.With(buildH.InProject).Get("/builds/{buildId}", buildH.Get)
			r.With(buildH.InProject).Post("/builds/{buildId}/retrigger", syncH.RetriggerBuild)
			r.With(buildH.InProject).Post("/builds/{buildId}/cancel", syncH.CancelBuild)
			r.Post("/sync", syncH.SyncProject)

			// Providers (admin+)
			r.Group(func(r chi.Router) {
				r.Use(RequireRole(models.RoleAdmin))
				r.Get("/providers", providerH.List)
				r.Post("/providers", providerH.Create)
				r.With(providerH.InProject).Put("/providers/{providerId}", providerH.Update)
				r.With(providerH.InProject).Delete("/providers/{providerId}", providerH.Delete)
				r.With(providerH.InProject).Post("/providers/{providerId}/test", providerH.Test)
				r.With(providerH.InProject).Post("/providers/{providerId}/sync", providerH.Sync)
			})

			// Members (admin+)
			r.Group(func(r chi.Router) {
				r.Use(RequireRole(models.RoleAdmin))
				r.Get("/members", memberH.List)
				r.Post("/members", memberH.Invite)
				r.Patch("/members/{memberId}/role", memberH.UpdateRole)
				r.Delete("/members/{memberId}", memberH.Remove)
			})

			// Notification channels (admin+)
			r.Group(func(r chi.Router) {
				r.Use(RequireRole(models.RoleAdmin))
				r.Get("/channels", channelH.List)
				r.Post("/channels", channelH.Create)
				r.With(channelH.InProject).Put("/channels/{channelId}", channelH.Update)
				r.With(channelH.InProject).Delete("/channels/{channelId}", channelH.Delete)
				r.With(channelH.InProject).Post("/channels/{channelId}/test", channelH.Test)
			})
		})
	})

	// SPA fallback: serve frontend static files
	serveSPA(r, cfg.FrontendDist)

	return r
}

func serveSPA(r chi.Router, distPath string) {
	if distPath == "" {
		return
	}

	absPath, err := filepath.Abs(distPath)
	if err != nil {
		return
	}

	if _, err := os.Stat(absPath); os.IsNotExist(err) {
		return
	}

	fileServer := http.FileServer(http.Dir(absPath))

	r.Get("/*", func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/api/") {
			http.NotFound(w, r)
			return
		}

		path := filepath.Join(absPath, r.URL.Path)
		if info, err := os.Stat(path); err == nil && !info.IsDir() {
			// Hashed filenames (build/, assets/) can be cached long-term.
			// Non-hashed files (app.js, style.css) must revalidate.
			if strings.HasPrefix(r.URL.Path, "/build/") || strings.HasPrefix(r.URL.Path, "/assets/") {
				w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
			} else {
				w.Header().Set("Cache-Control", "no-cache, must-revalidate")
			}
			fileServer.ServeHTTP(w, r)
			return
		}

		// Check if exact path has an SSG'd index.html
		candidate := filepath.Join(absPath, r.URL.Path, "index.html")
		if _, err := os.Stat(candidate); err == nil {
			w.Header().Set("Cache-Control", "no-cache, must-revalidate")
			http.ServeFile(w, r, candidate)
			return
		}

		// Dynamic route fallback: replace numeric segments with "_"
		// to match SSG placeholder pages (e.g. /projects/9 → /projects/_)
		if resolved := resolveDynamicRoute(absPath, r.URL.Path); resolved != "" {
			w.Header().Set("Cache-Control", "no-cache, must-revalidate")
			http.ServeFile(w, r, resolved)
			return
		}

		// Final fallback to root index.html
		indexPath := filepath.Join(absPath, "index.html")
		if _, err := os.Stat(indexPath); err == nil {
			w.Header().Set("Cache-Control", "no-cache, must-revalidate")
			http.ServeFile(w, r, indexPath)
			return
		}

		http.NotFound(w, r)
	})
}

// resolveDynamicRoute finds SSG placeholder pages for dynamic routes.
// First tries replacing numeric segments with "_" (e.g. /projects/9 → /projects/_).
// Then tries replacing any segment where the literal directory doesn't exist
// but a "_" placeholder does (e.g. /groups/ai-agent-lens → /groups/_).
func resolveDynamicRoute(absPath, urlPath string) string {
	parts := strings.Split(strings.Trim(urlPath, "/"), "/")

	// Pass 1: replace numeric segments with "_"
	changed := false
	for i, p := range parts {
		if _, err := strconv.Atoi(p); err == nil {
			parts[i] = "_"
			changed = true
		}
	}
	if changed {
		candidate := filepath.Join(absPath, filepath.Join(parts...), "index.html")
		if _, err := os.Stat(candidate); err == nil {
			return candidate
		}
	}

	// Pass 2: for each segment where the literal dir doesn't exist, try "_"
	parts = strings.Split(strings.Trim(urlPath, "/"), "/")
	for i := range parts {
		literalDir := filepath.Join(absPath, filepath.Join(parts[:i+1]...))
		if _, err := os.Stat(literalDir); err == nil {
			continue // literal directory exists, skip
		}
		original := parts[i]
		parts[i] = "_"
		candidate := filepath.Join(absPath, filepath.Join(parts...), "index.html")
		if _, err := os.Stat(candidate); err == nil {
			return candidate
		}
		parts[i] = original
	}
	return ""
}

func jsonResp(w http.ResponseWriter, status int, data any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(data)
}

func jsonError(w http.ResponseWriter, msg string, status int) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(map[string]string{"error": msg})
}
