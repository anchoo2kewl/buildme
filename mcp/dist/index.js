import express from "express";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { BuildMeClient } from "./api.js";
const BUILDME_API_URL = process.env.BUILDME_API_URL || "https://build.biswas.me";
const PORT = parseInt(process.env.PORT || "3001", 10);
/** Map known MCP client identifiers to friendly display names. */
const AGENT_NAME_MAP = {
    "claude-code": "Claude Code",
    "codex-cli": "Codex",
    "gemini-cli": "Gemini",
    "cursor": "Cursor",
    "windsurf": "Windsurf",
};
function normalizeAgentName(raw) {
    const key = raw.trim().toLowerCase();
    // The name goes into an HTTP header, which accepts only plain characters.
    return Object.hasOwn(AGENT_NAME_MAP, key) ? AGENT_NAME_MAP[key] : raw.replace(/[^\x20-\x7e]/g, "").trim().slice(0, 100);
}
const apiKeyCache = new Map();
const CACHE_TTL_MS = 5 * 60 * 1000;
// --- Persistent agent name cache ---
import { readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
const AGENT_CACHE_PATH = join(tmpdir(), "buildme-mcp-agents.json");
function loadAgentCache() {
    try {
        return JSON.parse(readFileSync(AGENT_CACHE_PATH, "utf-8"));
    }
    catch {
        return {};
    }
}
function saveAgentName(apiKeyHash, agentName) {
    const cache = loadAgentCache();
    cache[apiKeyHash] = agentName;
    try {
        writeFileSync(AGENT_CACHE_PATH, JSON.stringify(cache));
    }
    catch {
        /* best-effort */
    }
}
function getPersistedAgentName(apiKeyHash) {
    return loadAgentCache()[apiKeyHash];
}
function hashKey(key) {
    let h = 0;
    for (let i = 0; i < key.length; i++) {
        h = ((h << 5) - h + key.charCodeAt(i)) | 0;
    }
    return h.toString(36);
}
function formatResponse(data, verbose = false) {
    return verbose ? JSON.stringify(data, null, 2) : JSON.stringify(data);
}
const METADATA = z.looseObject({
    custom_headers: z.record(z.string(), z.record(z.string(), z.string())).optional(),
});
function parseMetadata(raw) {
    if (!raw || raw === "{}")
        return {};
    try {
        return JSON.parse(raw);
    }
    catch {
        return {};
    }
}
// --- Minimizer helpers ---
function minimizeDashboardEntry(entry) {
    return {
        project_id: entry.project.id,
        project_name: entry.project.name,
        builds: entry.builds.map((b) => ({
            id: b.id,
            branch: b.branch,
            status: b.status,
            commit_sha: b.commit_sha?.substring(0, 7),
            duration_ms: b.duration_ms,
            started_at: b.started_at,
            finished_at: b.finished_at,
        })),
    };
}
function minimizeBuild(b) {
    return {
        id: b.id,
        status: b.status,
        branch: b.branch,
        commit_sha: b.commit_sha?.substring(0, 7),
        commit_message: b.commit_message?.substring(0, 80),
        commit_author: b.commit_author,
        duration_ms: b.duration_ms,
        started_at: b.started_at,
        finished_at: b.finished_at,
        provider_type: b.provider_type,
    };
}
function minimizeDrift(d) {
    return {
        project_id: d.project_id,
        env: d.env,
        deployed_sha: d.deployed_sha?.substring(0, 7),
        health: d.health,
        head_sha: d.branch_head_sha?.substring(0, 7),
        is_drifted: d.is_drifted,
        commits_behind: d.commits_behind,
    };
}
/**
 * Create and configure the MCP server with all BuildMe tools.
 */
function createServer(client, cachedUser) {
    const server = new McpServer({
        name: "buildme",
        version: "1.0.0",
    });
    // --- get_me ---
    server.registerTool("get_me", {
        description: "Get current authenticated user info",
        inputSchema: z.object({ verbose: z.boolean().optional().describe("Return full details (default: false)") }),
    }, async ({ verbose }) => {
        const user = cachedUser ?? (await client.getMe());
        return { content: [{ type: "text", text: formatResponse(user, verbose) }] };
    });
    // --- get_dashboard ---
    server.registerTool("get_dashboard", {
        description: "All projects + latest builds per env (staging/uat/prod)",
        inputSchema: z.object({
            verbose: z.boolean().optional().describe("Return full details (default: false)"),
        }),
    }, async ({ verbose }) => {
        const data = await client.getDashboard();
        const result = verbose ? data : data.map(minimizeDashboardEntry);
        return { content: [{ type: "text", text: formatResponse(result, verbose) }] };
    });
    // --- get_drift ---
    server.registerTool("get_drift", {
        description: "Drift: deployed vs built versions + health per env",
        inputSchema: z.object({
            verbose: z.boolean().optional().describe("Return full details (default: false)"),
        }),
    }, async ({ verbose }) => {
        const data = await client.getDrift();
        const result = verbose ? data : data.map(minimizeDrift);
        return { content: [{ type: "text", text: formatResponse(result, verbose) }] };
    });
    // --- get_fleet_status ---
    server.registerTool("get_fleet_status", {
        description: "Unified fleet view: project × env with build status, health, HEAD vs deployed SHA, drift, and timing. Combines dashboard + drift into a single table.",
        inputSchema: z.object({
            project_id: z.string().optional().describe("Filter to a single project ID"),
            verbose: z.boolean().optional().describe("Return full details (default: false)"),
        }),
    }, async ({ project_id, verbose }) => {
        const [dashboard, drift] = await Promise.all([
            client.getDashboard(),
            client.getDrift(),
        ]);
        // Branch→env mapping
        const branchEnvMap = {
            main: "staging",
            uat: "uat",
            production: "production",
        };
        // Index drift by project_id+env
        const driftMap = new Map();
        for (const d of drift) {
            driftMap.set(`${d.project_id}:${d.env}`, d);
        }
        const rows = [];
        for (const entry of dashboard) {
            if (project_id && String(entry.project.id) !== project_id)
                continue;
            for (const build of entry.builds) {
                const env = branchEnvMap[build.branch] || build.branch;
                const driftEntry = driftMap.get(`${entry.project.id}:${env}`);
                // Health
                let health = "—";
                if (driftEntry) {
                    health = driftEntry.health === 200 ? "200 OK" : `${driftEntry.health}`;
                }
                // HEAD + Deployed
                const head = driftEntry?.branch_head_sha?.substring(0, 7) || build.commit_sha?.substring(0, 7) || "—";
                const deployed = driftEntry?.deployed_sha?.substring(0, 7) || "—";
                // Drift
                let driftStr = "in sync";
                if (driftEntry?.is_drifted) {
                    driftStr = driftEntry.commits_behind > 0
                        ? `behind (${driftEntry.commits_behind})`
                        : "drifted";
                }
                // Started
                let started = "—";
                if (build.started_at) {
                    const d = new Date(build.started_at);
                    started = `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")} UTC`;
                }
                // Elapsed
                let elapsed = "—";
                if (build.status === "running" || build.status === "queued") {
                    if (build.started_at) {
                        const ms = Date.now() - new Date(build.started_at).getTime();
                        const mins = Math.round(ms / 60000);
                        elapsed = mins < 1 ? "<1m" : `~${mins}m`;
                    }
                }
                else if (build.duration_ms != null) {
                    const secs = Math.round(build.duration_ms / 1000);
                    if (secs < 60)
                        elapsed = `${secs}s`;
                    else if (secs < 3600)
                        elapsed = `${Math.round(secs / 60)}m`;
                    else
                        elapsed = `${Math.round(secs / 3600)}h`;
                }
                rows.push({
                    project: entry.project.name,
                    project_id: entry.project.id,
                    env,
                    build: build.status,
                    build_id: build.id,
                    health,
                    head,
                    deployed,
                    drift: driftStr,
                    started,
                    elapsed,
                });
                // Remove from driftMap to track envs without builds
                driftMap.delete(`${entry.project.id}:${env}`);
            }
            // Add drift-only envs (have deployment but no build record for that branch)
            for (const [key, d] of driftMap) {
                if (d.project_id !== entry.project.id)
                    continue;
                if (project_id && String(d.project_id) !== project_id)
                    continue;
                rows.push({
                    project: entry.project.name,
                    project_id: d.project_id,
                    env: d.env,
                    build: "—",
                    build_id: null,
                    health: d.health === 200 ? "200 OK" : `${d.health}`,
                    head: d.branch_head_sha?.substring(0, 7) || "—",
                    deployed: d.deployed_sha?.substring(0, 7) || "—",
                    drift: d.is_drifted ? (d.commits_behind > 0 ? `behind (${d.commits_behind})` : "drifted") : "in sync",
                    started: "—",
                    elapsed: "—",
                });
            }
        }
        const result = verbose ? { rows, _raw: { dashboard, drift } } : rows;
        return { content: [{ type: "text", text: formatResponse(result, verbose) }] };
    });
    // --- sync_all ---
    server.registerTool("sync_all", {
        description: "Trigger sync for all projects, returns results",
        inputSchema: z.object({
            verbose: z.boolean().optional().describe("Return full details (default: false)"),
        }),
    }, async ({ verbose }) => {
        const data = await client.syncAll();
        return { content: [{ type: "text", text: formatResponse(data, verbose) }] };
    });
    // --- list_projects ---
    server.registerTool("list_projects", {
        description: "List user's projects with environment URLs and MCP info",
        inputSchema: z.object({
            verbose: z.boolean().optional().describe("Return full details (default: false)"),
        }),
    }, async ({ verbose }) => {
        const projects = await client.listProjects();
        const data = verbose
            ? projects
            : projects.map((p) => {
                const meta = parseMetadata(p.metadata);
                const base = { id: p.id, name: p.name, slug: p.slug };
                if (p.production_url)
                    base.production_url = p.production_url;
                if (p.staging_url)
                    base.staging_url = p.staging_url;
                if (meta.mcp_url)
                    base.mcp_url = meta.mcp_url;
                return base;
            });
        return { content: [{ type: "text", text: formatResponse(data, verbose) }] };
    });
    // --- get_project ---
    server.registerTool("get_project", {
        description: "Project details by ID",
        inputSchema: z.object({
            project_id: z.string().describe("Project ID"),
            verbose: z.boolean().optional().describe("Return full details (default: false)"),
        }),
    }, async ({ project_id, verbose }) => {
        const project = await client.getProject(project_id);
        return { content: [{ type: "text", text: formatResponse(project, verbose) }] };
    });
    // --- list_builds ---
    server.registerTool("list_builds", {
        description: "Builds for a project",
        inputSchema: z.object({
            project_id: z.string().describe("Project ID"),
            branch: z.string().optional().describe("Filter by branch"),
            status: z.string().optional().describe("Filter by status"),
            page: z.number().optional().describe("Page number"),
            verbose: z.boolean().optional().describe("Return full details (default: false)"),
        }),
    }, async ({ project_id, branch, status, page, verbose }) => {
        const result = await client.listBuilds(project_id, { branch, status, page });
        const data = verbose
            ? result
            : { builds: result.builds.map(minimizeBuild), total: result.total };
        return { content: [{ type: "text", text: formatResponse(data, verbose) }] };
    });
    // --- get_build ---
    server.registerTool("get_build", {
        description: "Build detail with jobs",
        inputSchema: z.object({
            project_id: z.string().describe("Project ID"),
            build_id: z.string().describe("Build ID"),
            verbose: z.boolean().optional().describe("Return full details (default: false)"),
        }),
    }, async ({ project_id, build_id, verbose }) => {
        const build = await client.getBuild(project_id, build_id);
        return { content: [{ type: "text", text: formatResponse(build, verbose) }] };
    });
    // --- sync_project ---
    server.registerTool("sync_project", {
        description: "Trigger sync for one project",
        inputSchema: z.object({
            project_id: z.string().describe("Project ID"),
            verbose: z.boolean().optional().describe("Return full details (default: false)"),
        }),
    }, async ({ project_id, verbose }) => {
        const data = await client.syncProject(project_id);
        return { content: [{ type: "text", text: formatResponse(data, verbose) }] };
    });
    // --- retrigger_build ---
    server.registerTool("retrigger_build", {
        description: "Retrigger a build on CI (re-runs the same commit)",
        inputSchema: z.object({
            project_id: z.string().describe("Project ID"),
            build_id: z.string().describe("Build ID"),
            verbose: z.boolean().optional().describe("Return full details (default: false)"),
        }),
    }, async ({ project_id, build_id, verbose }) => {
        const data = await client.retriggerBuild(project_id, build_id);
        return { content: [{ type: "text", text: formatResponse(data, verbose) }] };
    });
    // --- restart_build (alias for retrigger) ---
    server.registerTool("restart_build", {
        description: "Restart a build (alias for retrigger_build)",
        inputSchema: z.object({
            project_id: z.string().describe("Project ID"),
            build_id: z.string().describe("Build ID"),
            verbose: z.boolean().optional().describe("Return full details (default: false)"),
        }),
    }, async ({ project_id, build_id, verbose }) => {
        const data = await client.retriggerBuild(project_id, build_id);
        return { content: [{ type: "text", text: formatResponse(data, verbose) }] };
    });
    // --- cancel_build ---
    server.registerTool("cancel_build", {
        description: "Cancel a running/queued build on CI",
        inputSchema: z.object({
            project_id: z.string().describe("Project ID"),
            build_id: z.string().describe("Build ID"),
            verbose: z.boolean().optional().describe("Return full details (default: false)"),
        }),
    }, async ({ project_id, build_id, verbose }) => {
        const data = await client.cancelBuild(project_id, build_id);
        return { content: [{ type: "text", text: formatResponse(data, verbose) }] };
    });
    // --- watch_builds ---
    server.registerTool("watch_builds", {
        description: "Get active (running/queued) builds across all or one project. Returns adaptive poll_interval_seconds: 30s when builds are active, 300s when idle. Call this repeatedly to monitor build progress.",
        inputSchema: z.object({
            project_id: z.string().optional().describe("Project ID (omit for all projects)"),
            verbose: z.boolean().optional().describe("Return full details (default: false)"),
        }),
    }, async ({ project_id, verbose }) => {
        let activeBuilds = [];
        if (project_id) {
            const result = await client.listBuilds(project_id, { per_page: 20 });
            activeBuilds = (result.builds || [])
                .filter((b) => b.status === "running" || b.status === "queued")
                .map((b) => ({ ...minimizeBuild(b), project_id: b.project_id }));
        }
        else {
            const dashboard = await client.getDashboard();
            for (const entry of dashboard) {
                for (const b of entry.builds) {
                    if (b.status === "running" || b.status === "queued") {
                        activeBuilds.push({
                            ...minimizeBuild(b),
                            project_id: entry.project.id,
                            project_name: entry.project.name,
                        });
                    }
                }
            }
        }
        const hasActive = activeBuilds.length > 0;
        const result = {
            active_builds: activeBuilds,
            total_active: activeBuilds.length,
            poll_interval_seconds: hasActive ? 30 : 300,
            recommendation: hasActive
                ? `${activeBuilds.length} build(s) in progress. Poll again in 30s for updates.`
                : "No active builds. Poll again in 5 minutes.",
        };
        return { content: [{ type: "text", text: formatResponse(result, verbose) }] };
    });
    // --- get_version ---
    server.registerTool("get_version", {
        description: "BuildMe server version/commit/build_time",
        inputSchema: z.object({
            verbose: z.boolean().optional().describe("Return full details (default: false)"),
        }),
    }, async ({ verbose }) => {
        const version = await client.getVersion();
        return { content: [{ type: "text", text: formatResponse(version, verbose) }] };
    });
    // --- health_check ---
    server.registerTool("health_check", {
        description: "Server health status",
        inputSchema: z.object({
            verbose: z.boolean().optional().describe("Return full details (default: false)"),
        }),
    }, async ({ verbose }) => {
        const health = await client.healthCheck();
        return { content: [{ type: "text", text: formatResponse(health, verbose) }] };
    });
    // --- get_version_overview ---
    server.registerTool("get_version_overview", {
        description: "Latest version/health/resources for all projects and environments (from cached snapshots)",
        inputSchema: z.object({
            verbose: z.boolean().optional().describe("Return full details (default: false)"),
        }),
    }, async ({ verbose }) => {
        const data = await client.getVersionOverview();
        const result = verbose
            ? data
            : data.map((e) => ({
                project: e.project_name,
                env: e.env,
                sha: e.deployed_sha?.substring(0, 7),
                health: e.health_status,
                response_ms: e.response_time_ms,
                checked_at: e.checked_at,
            }));
        return { content: [{ type: "text", text: formatResponse(result, verbose) }] };
    });
    // --- get_version_history ---
    server.registerTool("get_version_history", {
        description: "Historical version snapshots for a project+environment",
        inputSchema: z.object({
            project_id: z.string().describe("Project ID"),
            env: z.string().optional().describe("Environment: staging, uat, production (default: production)"),
            limit: z.number().optional().describe("Max results (default: 50)"),
            verbose: z.boolean().optional().describe("Return full details (default: false)"),
        }),
    }, async ({ project_id, env, limit, verbose }) => {
        const data = await client.getVersionSnapshots(project_id, { env, limit });
        const result = verbose
            ? data
            : data.map((s) => ({
                sha: s.deployed_sha?.substring(0, 7),
                health: s.health_status,
                response_ms: s.response_time_ms,
                at: s.created_at,
            }));
        return { content: [{ type: "text", text: formatResponse(result, verbose) }] };
    });
    // --- update_project_headers ---
    server.registerTool("update_project_headers", {
        description: "Set custom HTTP headers per project per environment (e.g., Cloudflare Access tokens)",
        inputSchema: z.object({
            project_id: z.string().describe("Project ID"),
            env: z.enum(["staging", "uat", "production"]).describe("Environment"),
            headers: z
                .record(z.string(), z.string())
                .describe("Header key-value pairs to set. Pass empty object to clear."),
            verbose: z.boolean().optional().describe("Return full details (default: false)"),
        }),
    }, async ({ project_id, env, headers: newHeaders, verbose }) => {
        // Get existing project to merge metadata
        const project = await client.getProject(project_id);
        // Unlike parseMetadata, fail on unreadable data, because the update below replaces it.
        let meta;
        try {
            meta = METADATA.parse(JSON.parse(project.metadata || "{}"));
        }
        catch {
            throw new Error("The project metadata is not readable"); // the parser's message can contain a saved header
        }
        if (!meta.custom_headers)
            meta.custom_headers = {};
        if (Object.keys(newHeaders).length === 0) {
            delete meta.custom_headers[env];
        }
        else {
            meta.custom_headers[env] = newHeaders;
        }
        // Clean up empty custom_headers
        if (Object.keys(meta.custom_headers).length === 0) {
            delete meta.custom_headers;
        }
        const updated = await client.updateProject(project_id, {
            metadata: JSON.stringify(meta),
        });
        return {
            content: [
                {
                    type: "text",
                    text: formatResponse({ message: `Headers updated for ${env}`, project_id: updated.id }, verbose),
                },
            ],
        };
    });
    // --- get_build_stats ---
    server.registerTool("get_build_stats", {
        description: "Aggregate: success rate, avg duration, recent failures",
        inputSchema: z.object({
            project_id: z.string().optional().describe("Project ID (omit for all projects)"),
            verbose: z.boolean().optional().describe("Return full details (default: false)"),
        }),
    }, async ({ project_id, verbose }) => {
        // Compute stats from dashboard or build list data
        if (project_id) {
            const result = await client.listBuilds(project_id, { per_page: 100 });
            const builds = result.builds || [];
            const total = builds.length;
            const successes = builds.filter((b) => b.status === "success").length;
            const failures = builds.filter((b) => b.status === "failure").length;
            const durations = builds
                .filter((b) => b.duration_ms != null)
                .map((b) => b.duration_ms);
            const avgDuration = durations.length
                ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length)
                : null;
            const recentFailures = builds
                .filter((b) => b.status === "failure")
                .slice(0, 5)
                .map(minimizeBuild);
            const stats = {
                total_builds: total,
                success_rate: total ? `${((successes / total) * 100).toFixed(1)}%` : "N/A",
                failure_count: failures,
                avg_duration_ms: avgDuration,
                recent_failures: recentFailures,
            };
            return { content: [{ type: "text", text: formatResponse(stats, verbose) }] };
        }
        else {
            // Aggregate across all projects via dashboard
            const dashboard = await client.getDashboard();
            const allBuilds = dashboard.flatMap((e) => e.builds);
            const total = allBuilds.length;
            const successes = allBuilds.filter((b) => b.status === "success").length;
            const stats = {
                total_projects: dashboard.length,
                total_builds_sampled: total,
                success_rate: total ? `${((successes / total) * 100).toFixed(1)}%` : "N/A",
                projects: dashboard.map((e) => ({
                    project: e.project.name,
                    latest_status: e.builds[0]?.status ?? "no builds",
                })),
            };
            return { content: [{ type: "text", text: formatResponse(stats, verbose) }] };
        }
    });
    return server;
}
// --- Express app ---
const app = express();
app.use(express.json());
// Health endpoint
app.get("/health", (_req, res) => {
    res.json({ status: "ok", service: "buildme-mcp" });
});
// Version endpoint
app.get("/api/version", (_req, res) => {
    res.json({
        version: process.env.BUILDME_MCP_VERSION || "dev",
        git_commit: process.env.BUILDME_MCP_GIT_COMMIT || "unknown",
        build_time: process.env.BUILDME_MCP_BUILD_TIME || "unknown",
    });
});
// MCP endpoint — stateless: one transport per request
app.post("/", async (req, res) => {
    const apiKey = req.headers["x-api-key"];
    if (!apiKey) {
        res.status(401).json({ error: "Missing X-API-Key header" });
        return;
    }
    const client = new BuildMeClient(BUILDME_API_URL, apiKey);
    let cachedUser;
    const now = Date.now();
    const cached = apiKeyCache.get(apiKey);
    if (cached && cached.validUntil > now) {
        cachedUser = cached.user;
    }
    else {
        try {
            cachedUser = await client.getMe();
            apiKeyCache.set(apiKey, { user: cachedUser, validUntil: now + CACHE_TTL_MS });
        }
        catch {
            res.status(403).json({ error: "Invalid API key" });
            return;
        }
    }
    // Detect agent name from multiple sources
    const headerAgent = req.headers["x-agent-name"];
    if (headerAgent) {
        client.agentName = normalizeAgentName(headerAgent);
    }
    if (!client.agentName) {
        const messages = Array.isArray(req.body) ? req.body : [req.body];
        for (const msg of messages) {
            const name = msg?.params?._meta?.["io.modelcontextprotocol/clientInfo"]?.name ??
                (msg?.method === "initialize" ? msg?.params?.clientInfo?.name : undefined);
            if (typeof name === "string" && name) {
                client.agentName = normalizeAgentName(name);
                break;
            }
        }
    }
    if (!client.agentName) {
        const ua = (req.headers["user-agent"] || "").toLowerCase();
        for (const [key, name] of Object.entries(AGENT_NAME_MAP)) {
            if (ua.includes(key)) {
                client.agentName = name;
                break;
            }
        }
    }
    if (!client.agentName) {
        const entry = apiKeyCache.get(apiKey);
        if (entry?.agentName)
            client.agentName = entry.agentName;
    }
    const keyHash = hashKey(apiKey);
    if (!client.agentName) {
        const persisted = getPersistedAgentName(keyHash);
        if (persisted)
            client.agentName = persisted;
    }
    if (client.agentName) {
        const entry = apiKeyCache.get(apiKey);
        if (entry)
            entry.agentName = client.agentName;
        saveAgentName(keyHash, client.agentName);
    }
    const handler = toNodeHandler(createMcpHandler(() => createServer(client, cachedUser)));
    await handler(req, res, req.body);
});
app.get("/", (_req, res) => {
    res.status(405).json({ error: "Method not allowed — stateless server, use POST" });
});
app.delete("/", (_req, res) => {
    res.status(405).json({ error: "Method not allowed — stateless server, use POST" });
});
app.listen(PORT, () => {
    console.log(`BuildMe MCP server listening on port ${PORT}`);
    console.log(`API backend: ${BUILDME_API_URL}`);
});
//# sourceMappingURL=index.js.map