-- Isolated archive rehearsal parent. Core traffic keeps using public.kernel_runtime_events.
CREATE SCHEMA kernel_archive_pilot
    CREATE TABLE kernel_archive_pilot.kernel_runtime_events (
        LIKE public.kernel_runtime_events INCLUDING DEFAULTS INCLUDING CONSTRAINTS INCLUDING GENERATED,
        PRIMARY KEY (id, created_at)
    ) PARTITION BY RANGE (created_at);
