CREATE TABLE IF NOT EXISTS "layers" (
    "key" VARCHAR(80) NOT NULL,
    "digest" VARCHAR(100) NOT NULL,
    "size" BIGINT NOT NULL DEFAULT 0,
    "ref" TEXT NOT NULL,
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_used_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "layers_pkey" PRIMARY KEY ("key")
);

CREATE INDEX IF NOT EXISTS "idx_layers_last_used" ON "layers"("last_used_at");
CREATE INDEX IF NOT EXISTS "idx_layers_digest" ON "layers"("digest");

CREATE TABLE IF NOT EXISTS "build_sessions" (
    "id" UUID NOT NULL,
    "build_id" VARCHAR(80) NOT NULL,
    "deployment_id" UUID,
    "status" VARCHAR(16) NOT NULL DEFAULT 'running',
    "cache_hits" INTEGER NOT NULL DEFAULT 0,
    "stage_count" INTEGER NOT NULL DEFAULT 0,
    "started_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finished_at" TIMESTAMP(6),

    CONSTRAINT "build_sessions_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "idx_build_sessions_deployment" ON "build_sessions"("deployment_id");
CREATE INDEX IF NOT EXISTS "idx_build_sessions_status" ON "build_sessions"("status");

CREATE TABLE IF NOT EXISTS "stage_runs" (
    "session_id" UUID NOT NULL,
    "stage" VARCHAR(128) NOT NULL,
    "status" VARCHAR(16) NOT NULL DEFAULT 'running',
    "cache_hit" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "stage_runs_pkey" PRIMARY KEY ("session_id", "stage"),
    CONSTRAINT "stage_runs_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "build_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
