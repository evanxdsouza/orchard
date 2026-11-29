CREATE TABLE IF NOT EXISTS "instance_keys" (
    "name" VARCHAR(80) NOT NULL,
    "value" TEXT NOT NULL,
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "instance_keys_pkey" PRIMARY KEY ("name")
);
