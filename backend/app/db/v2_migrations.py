"""Versioned schema migrations for the V2 PostgreSQL database."""

from __future__ import annotations

import asyncio
import json
import ssl

import asyncpg

from app.services.v2_catalogue_hierarchy import default_classification, default_comparison_scope

MIGRATIONS = {
    "0001_accounts": """
        CREATE TABLE v2_users (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            username varchar(32) NOT NULL,
            username_key varchar(32) NOT NULL UNIQUE,
            password_hash text NOT NULL,
            role varchar(16) NOT NULL
                CHECK (role IN ('admin', 'confirmed', 'visitor')),
            created_at timestamptz NOT NULL DEFAULT now()
        );
        CREATE TABLE v2_installation (
            singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
            admin_user_id bigint UNIQUE REFERENCES v2_users(id),
            created_at timestamptz NOT NULL DEFAULT now()
        );
        INSERT INTO v2_installation (singleton) VALUES (true);
        CREATE TABLE v2_sessions (
            token_hash char(64) PRIMARY KEY,
            user_id bigint NOT NULL REFERENCES v2_users(id) ON DELETE CASCADE,
            created_at timestamptz NOT NULL DEFAULT now(),
            expires_at timestamptz NOT NULL
        );
        CREATE INDEX v2_sessions_expires_at_idx ON v2_sessions (expires_at);
        CREATE TABLE v2_auth_limits (
            key char(64) PRIMARY KEY,
            attempts integer NOT NULL,
            window_started_at timestamptz NOT NULL DEFAULT now()
        );
    """,
    "0002_products": """
        CREATE TABLE v2_products (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            data jsonb NOT NULL,
            revision integer NOT NULL DEFAULT 1,
            predecessor_id bigint REFERENCES v2_products(id),
            created_at timestamptz NOT NULL DEFAULT now(),
            updated_at timestamptz NOT NULL DEFAULT now()
        );
        CREATE TABLE v2_product_drafts (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            product_id bigint REFERENCES v2_products(id),
            author_id bigint NOT NULL REFERENCES v2_users(id),
            data jsonb NOT NULL,
            base_revision integer,
            revision integer NOT NULL DEFAULT 1,
            status varchar(16) NOT NULL DEFAULT 'draft'
                CHECK (status IN ('draft', 'approved')),
            change_kind varchar(16) NOT NULL DEFAULT 'correction'
                CHECK (change_kind IN ('correction', 'new_version')),
            created_at timestamptz NOT NULL DEFAULT now(),
            updated_at timestamptz NOT NULL DEFAULT now(),
            approved_at timestamptz,
            approved_by bigint REFERENCES v2_users(id),
            result_product_id bigint REFERENCES v2_products(id),
            CONSTRAINT v2_draft_base CHECK (
                (product_id IS NULL AND base_revision IS NULL) OR
                (product_id IS NOT NULL AND base_revision IS NOT NULL)
            )
        );
        CREATE INDEX v2_product_drafts_author_idx
            ON v2_product_drafts (author_id, status, updated_at DESC);
        CREATE INDEX v2_product_drafts_status_idx
            ON v2_product_drafts (status, updated_at DESC);
        CREATE UNIQUE INDEX v2_one_open_draft_per_author_product
            ON v2_product_drafts(author_id, product_id)
            WHERE status='draft' AND product_id IS NOT NULL;
        CREATE TABLE v2_product_events (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            product_id bigint NOT NULL REFERENCES v2_products(id),
            draft_id bigint NOT NULL REFERENCES v2_product_drafts(id),
            actor_id bigint NOT NULL REFERENCES v2_users(id),
            event_type varchar(24) NOT NULL,
            before_data jsonb,
            after_data jsonb NOT NULL,
            created_at timestamptz NOT NULL DEFAULT now()
        );
        CREATE INDEX v2_product_events_product_idx
            ON v2_product_events(product_id, created_at DESC);
    """,
    "0003_off_snapshots": """
        CREATE TABLE v2_product_off_snapshots (
            product_id bigint PRIMARY KEY REFERENCES v2_products(id) ON DELETE CASCADE,
            barcode varchar(14) NOT NULL,
            payload jsonb NOT NULL,
            fetched_at timestamptz NOT NULL DEFAULT now(),
            off_rev integer,
            off_last_modified_t bigint
        );
    """,
    "0004_recipes": """
        CREATE TABLE v2_recipes (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            author_id bigint NOT NULL REFERENCES v2_users(id),
            title varchar(200) NOT NULL CHECK (btrim(title) <> ''),
            description text NOT NULL DEFAULT '',
            base_servings numeric(12,3) NOT NULL CHECK (base_servings > 0),
            prep_minutes integer CHECK (prep_minutes >= 0),
            cook_minutes integer CHECK (cook_minutes >= 0),
            steps jsonb NOT NULL,
            revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
            created_at timestamptz NOT NULL DEFAULT now(),
            updated_at timestamptz NOT NULL DEFAULT now()
        );
        CREATE INDEX v2_recipes_title_idx ON v2_recipes (lower(title));
        CREATE TABLE v2_recipe_ingredients (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            recipe_id bigint NOT NULL REFERENCES v2_recipes(id) ON DELETE CASCADE,
            position integer NOT NULL CHECK (position >= 0),
            label varchar(200) NOT NULL CHECK (btrim(label) <> ''),
            amount numeric(12,3) CHECK (amount > 0),
            unit varchar(10),
            note varchar(1000) NOT NULL DEFAULT '',
            optional boolean NOT NULL DEFAULT false,
            product_id bigint REFERENCES v2_products(id),
            group_name varchar(100),
            CONSTRAINT v2_recipe_ingredient_target CHECK (
                (product_id IS NOT NULL) <> (group_name IS NOT NULL)
                AND (group_name IS NULL OR btrim(group_name) <> '')
            ),
            CONSTRAINT v2_recipe_ingredient_quantity CHECK (
                (amount IS NULL AND unit IS NULL) OR
                (amount IS NOT NULL AND unit IN ('g', 'kg', 'ml', 'cl', 'l', 'piece'))
            )
        );
        CREATE UNIQUE INDEX v2_recipe_ingredient_position_idx
            ON v2_recipe_ingredients (recipe_id, position);
        CREATE INDEX v2_recipe_ingredient_product_idx
            ON v2_recipe_ingredients (product_id) WHERE product_id IS NOT NULL;
    """,
    "0005_pwa_versions": """
        CREATE TABLE v2_pwa_versions (
            collection varchar(16) PRIMARY KEY,
            revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0)
        );
        INSERT INTO v2_pwa_versions(collection) VALUES ('products'), ('recipes');
        CREATE FUNCTION v2_bump_pwa_version() RETURNS trigger AS $$
        BEGIN
            UPDATE v2_pwa_versions SET revision=revision+1
            WHERE collection=CASE TG_TABLE_NAME
                WHEN 'v2_products' THEN 'products' ELSE 'recipes' END;
            RETURN NULL;
        END;
        $$ LANGUAGE plpgsql;
        CREATE TRIGGER v2_products_pwa_version
            AFTER INSERT OR UPDATE OR DELETE ON v2_products
            FOR EACH STATEMENT EXECUTE FUNCTION v2_bump_pwa_version();
        CREATE TRIGGER v2_recipes_pwa_version
            AFTER INSERT OR UPDATE OR DELETE ON v2_recipes
            FOR EACH STATEMENT EXECUTE FUNCTION v2_bump_pwa_version();
    """,

    "0007_price_history": """
        -- Retailer identity and physical/online store identity are distinct.
        CREATE TABLE v2_retailers (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            code varchar(50) NOT NULL UNIQUE,
            name varchar(200) NOT NULL,
            active boolean NOT NULL DEFAULT true,
            external_brand_aliases jsonb,
            import_key varchar(128) UNIQUE,
            CHECK (external_brand_aliases IS NULL OR
                   jsonb_typeof(external_brand_aliases) = 'array')
        );
        CREATE TABLE v2_stores (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            retailer_id bigint NOT NULL REFERENCES v2_retailers(id),
            external_store_id varchar(100),
            name varchar(300) NOT NULL,
            postal_code varchar(20),
            city varchar(200),
            latitude numeric,
            longitude numeric,
            supports_drive boolean NOT NULL DEFAULT false,
            supports_delivery boolean NOT NULL DEFAULT false,
            osm_type varchar(20),
            osm_id bigint,
            import_key varchar(128) UNIQUE,
            UNIQUE (retailer_id, id)
        );
        CREATE INDEX v2_stores_retailer_idx ON v2_stores(retailer_id);
        CREATE UNIQUE INDEX v2_stores_osm_idx
            ON v2_stores(osm_type, osm_id) WHERE osm_id IS NOT NULL;

        -- Personal price entries are private until an admin approves them.
        -- A capture draft stores the proposed reading, not a public offer.
        CREATE TABLE v2_price_drafts (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            author_id bigint NOT NULL REFERENCES v2_users(id),
            product_id bigint NOT NULL REFERENCES v2_products(id),
            retailer_id bigint NOT NULL REFERENCES v2_retailers(id),
            store_id bigint NOT NULL,
            entry_kind varchar(16) NOT NULL
                CHECK (entry_kind IN ('manual', 'capture')),
            captured_via varchar(16)
                CHECK (captured_via IN ('bookmarklet', 'paste')),
            source_url varchar(1000),
            price numeric(10,2) NOT NULL CHECK (price >= 0),
            quantity_text varchar(100),
            observed_at timestamptz NOT NULL,
            note varchar(1000),
            revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
            status varchar(16) NOT NULL DEFAULT 'draft'
                CHECK (status IN ('draft', 'approved', 'rejected')),
            reviewed_by bigint REFERENCES v2_users(id),
            reviewed_at timestamptz,
            created_at timestamptz NOT NULL DEFAULT now(),
            updated_at timestamptz NOT NULL DEFAULT now(),
            import_key varchar(128) UNIQUE,
            FOREIGN KEY (retailer_id, store_id)
                REFERENCES v2_stores(retailer_id, id),
            CHECK ((entry_kind = 'capture') = (captured_via IS NOT NULL)),
            CHECK ((status = 'draft' AND reviewed_by IS NULL
                    AND reviewed_at IS NULL) OR
                   (status IN ('approved', 'rejected')
                    AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL))
        );
        CREATE INDEX v2_price_drafts_author_idx
            ON v2_price_drafts(author_id, status, updated_at DESC);
        CREATE INDEX v2_price_drafts_review_idx
            ON v2_price_drafts(status, updated_at DESC);

        -- Each capture/connector fetch is retained, even when the price did
        -- not change. An offer is raw provenance, not the effective price.
        CREATE TABLE v2_offers (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            retailer_id bigint NOT NULL REFERENCES v2_retailers(id),
            store_id bigint NOT NULL,
            source_kind varchar(16) NOT NULL
                CHECK (source_kind IN ('connector', 'capture')),
            captured_via varchar(16)
                CHECK (captured_via IN ('bookmarklet', 'paste')),
            source_provider varchar(50),
            price_draft_id bigint REFERENCES v2_price_drafts(id),
            channel varchar(50) NOT NULL,
            external_product_id varchar(200),
            title varchar(500) NOT NULL,
            normalized_title varchar(500),
            brand varchar(200),
            quantity_text varchar(100),
            ean varchar(50),
            price_amount numeric(10,2) NOT NULL,
            unit_price_amount numeric(10,2),
            unit_price_unit varchar(20),
            promo_text varchar(500),
            available boolean NOT NULL DEFAULT true,
            image_url varchar(1000),
            product_url varchar(1000),
            collected_at timestamptz NOT NULL,
            raw_payload jsonb,
            import_key varchar(128) UNIQUE,
            UNIQUE (id, retailer_id, store_id),
            FOREIGN KEY (retailer_id, store_id)
                REFERENCES v2_stores(retailer_id, id),
            CHECK ((source_kind = 'capture') = (captured_via IS NOT NULL))
        );
        CREATE INDEX v2_offers_store_collected_idx
            ON v2_offers(store_id, collected_at DESC);
        CREATE TABLE v2_offer_product_links (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            offer_id bigint NOT NULL REFERENCES v2_offers(id),
            product_id bigint NOT NULL REFERENCES v2_products(id),
            link_type varchar(20) NOT NULL,
            confidence numeric(5,2),
            verified boolean NOT NULL DEFAULT false,
            note varchar(1000),
            created_at timestamptz NOT NULL DEFAULT now(),
            import_key varchar(128) UNIQUE,
            UNIQUE (offer_id, product_id)
        );
        CREATE INDEX v2_offer_product_links_product_idx
            ON v2_offer_product_links(product_id);

        -- One row per actual price change; corrections are manual observations
        -- with disputed value and resolution, not edits to historical prices.
        CREATE TABLE v2_price_observations (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            product_id bigint REFERENCES v2_products(id),
            retailer_id bigint NOT NULL REFERENCES v2_retailers(id),
            store_id bigint NOT NULL,
            offer_id bigint REFERENCES v2_offers(id),
            source varchar(20) NOT NULL
                CHECK (source IN ('manual', 'connector', 'third_party')),
            source_provider varchar(50),
            source_record_id varchar(128),
            contributor_id bigint REFERENCES v2_users(id),
            price_draft_id bigint REFERENCES v2_price_drafts(id),
            approved_by bigint REFERENCES v2_users(id),
            approved_at timestamptz,
            price numeric(10,2) NOT NULL CHECK (price >= 0),
            quantity_text varchar(100),
            unit_price_amount numeric(10,2),
            unit_price_unit varchar(20),
            available boolean NOT NULL DEFAULT true,
            observed_at timestamptz NOT NULL,
            note varchar(1000),
            created_at timestamptz NOT NULL DEFAULT now(),
            corrected_price numeric(10,2),
            correction_status varchar(20)
                CHECK (correction_status IN ('active', 'resolved')),
            resolved_by_observation_id bigint
                REFERENCES v2_price_observations(id),
            superseded boolean NOT NULL DEFAULT false,
            superseded_by_correction_id bigint
                REFERENCES v2_price_observations(id),
            import_key varchar(128) UNIQUE,
            FOREIGN KEY (retailer_id, store_id)
                REFERENCES v2_stores(retailer_id, id),
            FOREIGN KEY (offer_id, retailer_id, store_id)
                REFERENCES v2_offers(id, retailer_id, store_id),
            CHECK ((source = 'connector' AND offer_id IS NOT NULL) OR
                   (source IN ('manual', 'third_party') AND offer_id IS NULL)),
            CHECK (source <> 'third_party' OR
                   (source_provider IS NOT NULL AND btrim(source_provider) <> '')),
            CHECK (source = 'manual' OR
                   (corrected_price IS NULL AND correction_status IS NULL
                    AND resolved_by_observation_id IS NULL)),
            CHECK ((corrected_price IS NULL) = (correction_status IS NULL)),
            CHECK ((correction_status = 'resolved') =
                   (resolved_by_observation_id IS NOT NULL)
                   OR correction_status IS NULL),
            CHECK (NOT superseded OR source <> 'manual'),
            CHECK (superseded = (superseded_by_correction_id IS NOT NULL)),
            CHECK ((approved_by IS NULL) = (approved_at IS NULL)),
            CHECK (price_draft_id IS NULL OR
                   (contributor_id IS NOT NULL AND approved_by IS NOT NULL))
        );
        CREATE INDEX v2_price_observations_product_store_idx
            ON v2_price_observations(product_id, store_id, observed_at DESC, id DESC);
        CREATE INDEX v2_price_observations_store_idx
            ON v2_price_observations(store_id, observed_at DESC);
        CREATE UNIQUE INDEX v2_price_observations_draft_idx
            ON v2_price_observations(price_draft_id)
            WHERE price_draft_id IS NOT NULL;
        CREATE UNIQUE INDEX v2_price_observations_connector_offer_idx
            ON v2_price_observations(offer_id) WHERE source = 'connector';
        CREATE UNIQUE INDEX v2_price_observations_manual_idx
            ON v2_price_observations(product_id, store_id, observed_at, price,
                coalesce(quantity_text, '')) WHERE source = 'manual';
    """,
    "0008_auth_limit_cleanup": """
        DELETE FROM v2_auth_limits
        WHERE window_started_at < now() - interval '1 hour';
        CREATE INDEX v2_auth_limits_window_idx
            ON v2_auth_limits(window_started_at);
    """,
    "0009_price_channels": """
        -- A physical store and its drive/delivery services are separate
        -- contexts for price comparison, even if they share store identity.
        ALTER TABLE v2_price_drafts ADD COLUMN sales_channel varchar(16)
            NOT NULL DEFAULT 'in_store'
            CHECK (sales_channel IN ('in_store', 'drive', 'delivery'));
        ALTER TABLE v2_price_observations ADD COLUMN sales_channel varchar(16)
            NOT NULL DEFAULT 'in_store'
            CHECK (sales_channel IN ('in_store', 'drive', 'delivery'));
        DROP INDEX v2_price_observations_manual_idx;
        CREATE UNIQUE INDEX v2_price_observations_manual_idx
            ON v2_price_observations(product_id, store_id, sales_channel,
                observed_at, price, coalesce(quantity_text, ''))
            WHERE source = 'manual';
        CREATE INDEX v2_price_observations_product_date_idx
            ON v2_price_observations(product_id, observed_at DESC, id DESC)
            WHERE NOT superseded;
    """,
    "0010_shared_off_quota": """
        -- A single admission ledger is shared by every backend process using
        -- this instance database. The advisory lock makes count + insert atomic.
        CREATE TABLE v2_off_rate_events (
            bucket varchar(16) NOT NULL CHECK (bucket IN ('product', 'search')),
            admitted_at timestamptz NOT NULL
        );
        CREATE INDEX v2_off_rate_events_window_idx
            ON v2_off_rate_events(bucket, admitted_at);
    """,
    "0011_instance_transfer": """
        -- Identity is stable for repeated point-in-time exports from an instance.
        CREATE TABLE v2_transfer_instance (
            singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
            instance_id uuid NOT NULL DEFAULT gen_random_uuid()
        );
        INSERT INTO v2_transfer_instance(singleton) VALUES(true);
        CREATE TABLE v2_transfer_product_map (
            source_instance uuid NOT NULL,
            source_id bigint NOT NULL CHECK(source_id > 0),
            target_id bigint NOT NULL REFERENCES v2_products(id),
            fingerprint char(64) NOT NULL,
            PRIMARY KEY(source_instance, source_id)
        );
    """,
    "0012_off_refresh_queue": """
        CREATE TABLE v2_off_refresh_queue (
            product_id bigint PRIMARY KEY REFERENCES v2_products(id) ON DELETE CASCADE,
            requested_at timestamptz NOT NULL DEFAULT now(),
            next_attempt_at timestamptz NOT NULL DEFAULT now(),
            attempts integer NOT NULL DEFAULT 0,
            last_error varchar(50)
        );
        CREATE INDEX v2_off_refresh_queue_due_idx
            ON v2_off_refresh_queue(next_attempt_at, requested_at);
    """,
    "0013_content_moderation": """
        CREATE TABLE v2_content_reports (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            kind varchar(16) NOT NULL CHECK (kind IN ('product', 'recipe')),
            content_id bigint NOT NULL CHECK (content_id > 0),
            reporter_id bigint NOT NULL REFERENCES v2_users(id),
            reason varchar(1000) NOT NULL CHECK (btrim(reason) <> ''),
            status varchar(16) NOT NULL DEFAULT 'open'
                CHECK (status IN ('open', 'dismissed', 'withdrawn')),
            created_at timestamptz NOT NULL DEFAULT now(),
            reviewed_at timestamptz,
            reviewed_by bigint REFERENCES v2_users(id)
        );
        CREATE UNIQUE INDEX v2_one_open_report_per_user_content
            ON v2_content_reports(kind, content_id, reporter_id)
            WHERE status='open';
        CREATE INDEX v2_content_reports_queue
            ON v2_content_reports(status, created_at, id);
        CREATE TABLE v2_content_withdrawals (
            kind varchar(16) NOT NULL CHECK (kind IN ('product', 'recipe')),
            content_id bigint NOT NULL CHECK (content_id > 0),
            reason varchar(1000) NOT NULL,
            withdrawn_at timestamptz NOT NULL DEFAULT now(),
            withdrawn_by bigint NOT NULL REFERENCES v2_users(id),
            PRIMARY KEY(kind, content_id)
        );
        ALTER TABLE v2_product_drafts
            DROP CONSTRAINT v2_product_drafts_status_check;
        ALTER TABLE v2_product_drafts
            ADD CONSTRAINT v2_product_drafts_status_check
            CHECK (status IN ('draft', 'approved', 'rejected'));
        ALTER TABLE v2_product_drafts
            ADD COLUMN rejected_at timestamptz,
            ADD COLUMN rejected_by bigint REFERENCES v2_users(id);
    """,
    "0014_account_erasure": """
        -- Published contributions outlive the account, but no stable author
        -- identifier may remain on them after the account is deleted.
        ALTER TABLE v2_recipes ALTER COLUMN author_id DROP NOT NULL;
        ALTER TABLE v2_product_events ALTER COLUMN actor_id DROP NOT NULL;
        ALTER TABLE v2_product_events ALTER COLUMN draft_id DROP NOT NULL;
    """,
    "0015_price_days": """
        -- The current dev schema stores readings as timestamptz. Normalize
        -- them to noon in Europe/Paris so the actual time of day is discarded.
        UPDATE v2_price_drafts SET observed_at =
            ((observed_at AT TIME ZONE 'Europe/Paris')::date + time '12:00')
            AT TIME ZONE 'Europe/Paris';
        UPDATE v2_price_observations SET observed_at =
            ((observed_at AT TIME ZONE 'Europe/Paris')::date + time '12:00')
            AT TIME ZONE 'Europe/Paris';
    """,
    "0016_recipe_review": """
        -- Existing recipes are already published. New creations and edits
        -- enter this private review queue before touching public rows.
        CREATE TABLE v2_recipe_submissions (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            author_id bigint NOT NULL REFERENCES v2_users(id) ON DELETE CASCADE,
            recipe_id bigint REFERENCES v2_recipes(id) ON DELETE CASCADE,
            payload jsonb NOT NULL,
            revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
            base_revision integer CHECK (base_revision > 0),
            status varchar(16) NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'approved', 'rejected')),
            created_at timestamptz NOT NULL DEFAULT now(),
            reviewed_at timestamptz,
            reviewer_id bigint REFERENCES v2_users(id) ON DELETE SET NULL,
            result_recipe_id bigint REFERENCES v2_recipes(id) ON DELETE SET NULL,
            CONSTRAINT v2_recipe_submission_target CHECK
                ((recipe_id IS NULL) = (base_revision IS NULL))
        );
        CREATE INDEX v2_recipe_review_queue
            ON v2_recipe_submissions(status, created_at, id);
        CREATE INDEX v2_recipe_submission_author
            ON v2_recipe_submissions(author_id, created_at DESC);
        CREATE UNIQUE INDEX v2_one_pending_recipe_edit
            ON v2_recipe_submissions(author_id, recipe_id)
            WHERE status='pending' AND recipe_id IS NOT NULL;
    """,
    "0017_local_basket_only": """
        -- Refuse to discard unexpected rows while removing obsolete storage.
        DO $$
        BEGIN
            IF to_regclass('v2_user_baskets') IS NOT NULL THEN
                IF EXISTS (SELECT 1 FROM v2_user_baskets) THEN
                    RAISE EXCEPTION 'Obsolete basket table is not empty';
                END IF;
                DROP TABLE v2_user_baskets;
            END IF;
        END
        $$;
    """,
    "0018_open_prices_sync": """
        -- Shared scheduler state prevents bursts across backend workers/restarts.
        CREATE TABLE v2_open_prices_sync_control (
            singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
            next_run_at timestamptz NOT NULL DEFAULT now()
        );
        INSERT INTO v2_open_prices_sync_control(singleton) VALUES(true);
        CREATE TABLE v2_open_prices_sync_state (
            product_id bigint PRIMARY KEY REFERENCES v2_products(id) ON DELETE CASCADE,
            checked_at timestamptz NOT NULL,
            imported_count integer NOT NULL DEFAULT 0
        );
        CREATE INDEX v2_open_prices_sync_checked_idx
            ON v2_open_prices_sync_state(checked_at);
    """,
    "0019_capture_draft_prices": """
        -- A captured price can wait privately for its product draft to be
        -- approved. Once published, the price is relinked to that product and
        -- still needs its own moderation decision.
        ALTER TABLE v2_price_drafts ALTER COLUMN product_id DROP NOT NULL;
        ALTER TABLE v2_price_drafts ADD COLUMN product_draft_id bigint
            REFERENCES v2_product_drafts(id) ON DELETE CASCADE;
        ALTER TABLE v2_price_drafts ADD COLUMN capture_ean varchar(14)
            CHECK (capture_ean ~ '^([0-9]{8}|[0-9]{12}|[0-9]{13}|[0-9]{14})$');
        ALTER TABLE v2_price_drafts ADD CONSTRAINT v2_price_draft_target
            CHECK ((product_id IS NOT NULL) <> (product_draft_id IS NOT NULL));
        CREATE INDEX v2_price_drafts_product_draft_idx
            ON v2_price_drafts(product_draft_id)
            WHERE product_draft_id IS NOT NULL;
    """,
    "0020_store_aliases": """
        ALTER TABLE v2_price_drafts ADD COLUMN captured_store_name varchar(300);
        -- An alternative name is not a store edit until separately approved.
        -- Source identifies the naming system, not a price source or location.
        CREATE TABLE v2_store_aliases (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            store_id bigint NOT NULL REFERENCES v2_stores(id) ON DELETE CASCADE,
            source varchar(24) NOT NULL CHECK
                (source IN ('retailer','open_food_facts','open_prices')),
            name varchar(300) NOT NULL,
            name_key varchar(300) NOT NULL,
            approved_by bigint REFERENCES v2_users(id) ON DELETE SET NULL,
            created_at timestamptz NOT NULL DEFAULT now(),
            UNIQUE (store_id, source, name_key)
        );
        CREATE INDEX v2_store_aliases_lookup_idx
            ON v2_store_aliases(source, name_key);
        CREATE TABLE v2_store_alias_proposals (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            store_id bigint NOT NULL REFERENCES v2_stores(id) ON DELETE CASCADE,
            author_id bigint NOT NULL REFERENCES v2_users(id),
            source varchar(24) NOT NULL CHECK
                (source IN ('retailer','open_food_facts','open_prices')),
            name varchar(300) NOT NULL,
            name_key varchar(300) NOT NULL,
            status varchar(16) NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending','approved','rejected')),
            reviewed_by bigint REFERENCES v2_users(id) ON DELETE SET NULL,
            reviewed_at timestamptz,
            created_at timestamptz NOT NULL DEFAULT now(),
            CHECK ((status='pending' AND reviewed_by IS NULL AND reviewed_at IS NULL)
                OR (status<>'pending' AND reviewed_at IS NOT NULL))
        );
        CREATE UNIQUE INDEX v2_store_alias_proposals_pending_idx
            ON v2_store_alias_proposals(store_id, source, name_key)
            WHERE status='pending';
        CREATE INDEX v2_store_alias_proposals_review_idx
            ON v2_store_alias_proposals(status, created_at, id);
    """,
    "0021_bookmarklet_price_source": """
        -- Older approved captures were labelled manual. Keep their provenance
        -- on the public observation even after private draft retention expires.
        ALTER TABLE v2_price_observations
            ADD COLUMN source_url varchar(1000),
            ADD COLUMN capture_ean varchar(14)
                CHECK (capture_ean IS NULL OR capture_ean ~ '^([0-9]{8}|[0-9]{12}|[0-9]{13}|[0-9]{14})$');
        ALTER TABLE v2_price_observations
            DROP CONSTRAINT v2_price_observations_source_check;
        ALTER TABLE v2_price_observations
            ADD CONSTRAINT v2_price_observations_source_check
            CHECK (source IN ('manual','bookmarklet','connector','third_party'));
        ALTER TABLE v2_price_observations
            DROP CONSTRAINT v2_price_observations_check;
        ALTER TABLE v2_price_observations
            ADD CONSTRAINT v2_price_observations_check
            CHECK ((source='connector' AND offer_id IS NOT NULL)
                OR (source IN ('manual','bookmarklet','third_party')
                    AND offer_id IS NULL));
        ALTER TABLE v2_price_observations
            DROP CONSTRAINT v2_price_observations_check2;
        ALTER TABLE v2_price_observations
            ADD CONSTRAINT v2_price_observations_check2
            CHECK (source IN ('manual','bookmarklet') OR
                (corrected_price IS NULL AND correction_status IS NULL
                    AND resolved_by_observation_id IS NULL));
        UPDATE v2_price_observations o
        SET source='bookmarklet',source_url=d.source_url,capture_ean=d.capture_ean
        FROM v2_price_drafts d
        WHERE o.price_draft_id=d.id AND d.captured_via='bookmarklet'
            AND o.source='manual';
    """,

    "0022_duplicate_merges": """
        ALTER TABLE v2_content_reports ADD COLUMN report_type varchar(16) NOT NULL
            DEFAULT 'general' CHECK (report_type IN ('general','duplicate'));
        ALTER TABLE v2_content_reports ADD COLUMN duplicate_url varchar(1000);
        ALTER TABLE v2_content_reports ADD COLUMN duplicate_id bigint;
        ALTER TABLE v2_content_reports DROP CONSTRAINT v2_content_reports_kind_check;
        ALTER TABLE v2_content_reports ADD CONSTRAINT v2_content_reports_kind_check
            CHECK (kind IN ('product','recipe','store'));
        ALTER TABLE v2_content_reports DROP CONSTRAINT v2_content_reports_status_check;
        ALTER TABLE v2_content_reports ADD CONSTRAINT v2_content_reports_status_check
            CHECK (status IN ('open','dismissed','withdrawn','merged'));
        DROP INDEX v2_one_open_report_per_user_content;
        CREATE UNIQUE INDEX v2_one_open_report_per_user_content
            ON v2_content_reports(kind,content_id,reporter_id,report_type)
            WHERE status='open';
        CREATE TABLE v2_content_merges (
            kind varchar(16) NOT NULL CHECK(kind IN ('product','store')),
            from_id bigint NOT NULL CHECK(from_id > 0),
            to_id bigint NOT NULL CHECK(to_id > 0),
            report_id bigint REFERENCES v2_content_reports(id) ON DELETE SET NULL,
            from_snapshot jsonb NOT NULL,
            to_snapshot jsonb NOT NULL,
            result_snapshot jsonb NOT NULL,
            merged_by bigint REFERENCES v2_users(id) ON DELETE SET NULL,
            merged_at timestamptz NOT NULL DEFAULT now(),
            PRIMARY KEY(kind,from_id),
            CHECK(from_id <> to_id)
        );
        CREATE INDEX v2_content_merges_to_idx ON v2_content_merges(kind,to_id);
        CREATE TABLE v2_store_osm_aliases (
            osm_type varchar(20) NOT NULL,
            osm_id bigint NOT NULL,
            store_id bigint NOT NULL REFERENCES v2_stores(id),
            PRIMARY KEY(osm_type,osm_id)
        );
        CREATE INDEX v2_store_osm_aliases_store_idx ON v2_store_osm_aliases(store_id);
        -- Offers and observations reference a compound store key; both must move
        -- in one transaction before that compound FK is checked.
        DO $$ DECLARE fk record; BEGIN
            FOR fk IN SELECT conname FROM pg_constraint
                WHERE conrelid='v2_price_observations'::regclass
                  AND confrelid='v2_offers'::regclass AND contype='f'
            LOOP
                EXECUTE format('ALTER TABLE v2_price_observations ALTER CONSTRAINT %I DEFERRABLE INITIALLY DEFERRED',fk.conname);
            END LOOP;
        END $$;
    """,

    "0023_merge_manual_observations": """
        -- Keep both approved readings when a duplicate-sheet merge makes their
        -- manual uniqueness keys equal. Ordinary new manual readings remain unique.
        ALTER TABLE v2_price_observations ADD COLUMN merge_duplicate_of_id bigint
            REFERENCES v2_price_observations(id);
        DROP INDEX v2_price_observations_manual_idx;
        CREATE UNIQUE INDEX v2_price_observations_manual_idx
            ON v2_price_observations(product_id, store_id, sales_channel,
                observed_at, price, coalesce(quantity_text, ''))
            WHERE source='manual' AND merge_duplicate_of_id IS NULL;
        CREATE INDEX v2_price_observations_merge_duplicate_idx
            ON v2_price_observations(merge_duplicate_of_id)
            WHERE merge_duplicate_of_id IS NOT NULL;
    """,
    "0024_retailer_groups": """
        -- Source retailer rows and their price references remain unchanged.
        CREATE TABLE v2_retailer_groups (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            name varchar(200) NOT NULL CHECK (btrim(name) <> ''),
            name_key varchar(200) NOT NULL UNIQUE
        );
        ALTER TABLE v2_retailers
            ADD COLUMN group_id bigint REFERENCES v2_retailer_groups(id);
        INSERT INTO v2_retailer_groups(name,name_key)
        SELECT DISTINCT ON (lower(btrim(name))) btrim(name),lower(btrim(name))
        FROM v2_retailers ORDER BY lower(btrim(name)),id;
        INSERT INTO v2_retailer_groups(name,name_key) VALUES
            ('Auchan','auchan'),('Carrefour','carrefour'),
            ('Intermarché','intermarché'),('E.Leclerc','e.leclerc')
        ON CONFLICT(name_key) DO NOTHING;
        UPDATE v2_retailers r SET group_id=g.id
        FROM v2_retailer_groups g WHERE g.name_key=lower(btrim(r.name));

        -- Explicitly verified families; other chains are never grouped by
        -- fuzzy similarity or corporate ownership.
        UPDATE v2_retailers r SET group_id=g.id
        FROM v2_retailer_groups g
        WHERE g.name_key='auchan'
          AND lower(btrim(r.name)) IN ('auchan','auchan supermarché');
        UPDATE v2_retailers r SET group_id=g.id
        FROM v2_retailer_groups g
        WHERE g.name_key='carrefour'
          AND lower(btrim(r.name)) IN (
            'carrefour','carrefour city','carrefour contact',
            'carrefour express','carrefour market');
        UPDATE v2_retailers r SET group_id=g.id
        FROM v2_retailer_groups g
        WHERE g.name_key='intermarché'
          AND lower(btrim(r.name)) IN (
            'intermarché','intermarché contact','intermarché hyper',
            'intermarché super');
        UPDATE v2_retailers r SET group_id=g.id
        FROM v2_retailer_groups g
        WHERE g.name_key='e.leclerc'
          AND lower(btrim(r.name)) IN (
            'e.leclerc','e. leclerc','e.leclerc drive',
            'e. leclerc drive','e.leclerc express',
            'centre commercial e.leclerc');
        DELETE FROM v2_retailer_groups g
        WHERE NOT EXISTS (SELECT 1 FROM v2_retailers r WHERE r.group_id=g.id);
        ALTER TABLE v2_retailers ALTER COLUMN group_id SET NOT NULL;
        CREATE INDEX v2_retailers_group_idx ON v2_retailers(group_id);
        -- A source-label mapping survives future imports of the same label,
        -- even after an administrator moves it to another group.
        CREATE TABLE v2_retailer_group_names (
            name_key varchar(200) PRIMARY KEY,
            group_id bigint NOT NULL REFERENCES v2_retailer_groups(id)
        );
        INSERT INTO v2_retailer_group_names(name_key,group_id)
        SELECT DISTINCT ON (lower(btrim(name))) lower(btrim(name)),group_id
        FROM v2_retailers ORDER BY lower(btrim(name)),id;
        CREATE FUNCTION v2_retailer_default_group() RETURNS trigger AS $$
        DECLARE source_key varchar(200);
        BEGIN
            IF NEW.group_id IS NULL THEN
                source_key := lower(btrim(NEW.name));
                SELECT group_id INTO NEW.group_id FROM v2_retailer_group_names
                WHERE name_key=source_key FOR UPDATE;
                IF NEW.group_id IS NULL THEN
                    INSERT INTO v2_retailer_groups(name,name_key)
                    VALUES (btrim(NEW.name),source_key)
                    ON CONFLICT (name_key) DO NOTHING;
                    SELECT id INTO NEW.group_id FROM v2_retailer_groups
                    WHERE name_key=source_key;
                    INSERT INTO v2_retailer_group_names(name_key,group_id)
                    VALUES (source_key,NEW.group_id) ON CONFLICT DO NOTHING;
                    SELECT group_id INTO NEW.group_id FROM v2_retailer_group_names
                    WHERE name_key=source_key;
                END IF;
            END IF;
            RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;
        CREATE TRIGGER v2_retailer_default_group_before_insert
            BEFORE INSERT ON v2_retailers FOR EACH ROW
            EXECUTE FUNCTION v2_retailer_default_group();
        CREATE TABLE v2_retailer_group_events (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            retailer_id bigint NOT NULL REFERENCES v2_retailers(id),
            from_group_id bigint NOT NULL REFERENCES v2_retailer_groups(id),
            to_group_id bigint NOT NULL REFERENCES v2_retailer_groups(id),
            actor_id bigint REFERENCES v2_users(id) ON DELETE SET NULL,
            changed_at timestamptz NOT NULL DEFAULT now(),
            CHECK (from_group_id <> to_group_id)
        );
    """,
    "0025_merge_source_retailers_and_barcode_sync": """
        -- Canonical retailer/store IDs remain consistent for existing composite
        -- foreign keys. Keep the source label independently for audit/display.
        -- Persist verified families even on a fresh empty installation.
        INSERT INTO v2_retailer_groups(name,name_key) VALUES
            ('Auchan','auchan'),('Carrefour','carrefour'),
            ('Intermarché','intermarché'),('E.Leclerc','e.leclerc')
        ON CONFLICT(name_key) DO NOTHING;
        -- Seed verified family labels even if that variant did not exist
        -- when migration 0024 ran. An explicit admin assignment wins.
        INSERT INTO v2_retailer_group_names(name_key,group_id)
        SELECT aliases.name_key,g.id FROM (VALUES
            ('auchan','auchan'),('auchan supermarché','auchan'),
            ('carrefour','carrefour'),('carrefour city','carrefour'),
            ('carrefour contact','carrefour'),('carrefour express','carrefour'),
            ('carrefour market','carrefour'),
            ('intermarché','intermarché'),('intermarché contact','intermarché'),
            ('intermarché hyper','intermarché'),('intermarché super','intermarché'),
            ('e.leclerc','e.leclerc'),('e. leclerc','e.leclerc'),
            ('e.leclerc drive','e.leclerc'),('e. leclerc drive','e.leclerc'),
            ('e.leclerc express','e.leclerc'),
            ('centre commercial e.leclerc','e.leclerc')
        ) AS aliases(name_key,group_key)
        JOIN v2_retailer_groups g ON g.name_key=aliases.group_key
        ON CONFLICT(name_key) DO NOTHING;

        ALTER TABLE v2_price_drafts ADD COLUMN source_retailer_id bigint
            REFERENCES v2_retailers(id);
        ALTER TABLE v2_offers ADD COLUMN source_retailer_id bigint
            REFERENCES v2_retailers(id);
        ALTER TABLE v2_price_observations ADD COLUMN source_retailer_id bigint
            REFERENCES v2_retailers(id);
        CREATE INDEX v2_open_prices_source_record_idx
            ON v2_price_observations(product_id,source_record_id)
            WHERE source_provider='open_prices';

        -- A merged product may own several valid GTINs. Throttle each GTIN
        -- separately while still attaching imported prices to the canonical ID.
        ALTER TABLE v2_open_prices_sync_state DROP CONSTRAINT v2_open_prices_sync_state_pkey;
        ALTER TABLE v2_open_prices_sync_state ADD COLUMN barcode varchar(14);
        UPDATE v2_open_prices_sync_state s SET barcode=CASE
            WHEN p.data->>'ean' ~ '^([0-9]{8}|[0-9]{12}|[0-9]{13}|[0-9]{14})$'
            THEN p.data->>'ean' ELSE 'legacy:unknown' END
        FROM v2_products p WHERE p.id=s.product_id;
        ALTER TABLE v2_open_prices_sync_state ALTER COLUMN barcode SET NOT NULL;
        ALTER TABLE v2_open_prices_sync_state
            ADD PRIMARY KEY(product_id,barcode);
    """,

    "0026_account_security": """
        CREATE TABLE v2_mfa_credentials (
            user_id bigint PRIMARY KEY REFERENCES v2_users(id) ON DELETE CASCADE,
            secret_ciphertext text NOT NULL,
            created_at timestamptz NOT NULL DEFAULT now(),
            pending_expires_at timestamptz,
            enabled_at timestamptz,
            last_step bigint
        );
        CREATE TABLE v2_mfa_recovery_codes (
            user_id bigint NOT NULL REFERENCES v2_users(id) ON DELETE CASCADE,
            code_hash char(64) NOT NULL,
            PRIMARY KEY(user_id,code_hash)
        );
        CREATE TABLE v2_api_tokens (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            user_id bigint NOT NULL REFERENCES v2_users(id) ON DELETE CASCADE,
            label varchar(80) NOT NULL CHECK (btrim(label) <> ''),
            token_hash char(64) NOT NULL UNIQUE,
            scope varchar(16) NOT NULL CHECK (scope IN ('read','contribute')),
            created_at timestamptz NOT NULL DEFAULT now(),
            expires_at timestamptz NOT NULL,
            last_used_at timestamptz,
            revoked_at timestamptz
        );
        CREATE INDEX v2_api_tokens_user_idx ON v2_api_tokens(user_id,created_at DESC);
    """,
    "0027_catalogue_hierarchy": """
        CREATE TABLE v2_catalogue_classifications (
            group_key varchar(100) PRIMARY KEY,
            group_name varchar(100) NOT NULL,
            department varchar(80) NOT NULL,
            family varchar(80) NOT NULL,
            source varchar(16) NOT NULL
                CHECK (source IN ('local_tag','group_name','unclassified','manual')),
            revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
            updated_at timestamptz NOT NULL DEFAULT now(),
            CHECK (btrim(group_name) <> '' AND btrim(department) <> '' AND btrim(family) <> '')
        );
    """,
    "0028_catalogue_comparison_scopes": """
        ALTER TABLE v2_catalogue_classifications
        ADD COLUMN comparison_scope varchar(80)
        CHECK (comparison_scope IS NULL OR btrim(comparison_scope) <> '');
    """,
    "0029_store_lifecycle": """
        ALTER TABLE v2_stores ADD COLUMN active boolean NOT NULL DEFAULT true;
        CREATE INDEX v2_stores_active_idx ON v2_stores(id) WHERE active;
        -- Preserve only source identifiers after a permanent deletion, so a
        -- later price sync cannot silently recreate the removed location.
        CREATE TABLE v2_deleted_store_sources (
            source_key text PRIMARY KEY,
            deleted_at timestamptz NOT NULL DEFAULT now()
        );
    """,

    "0032_connector_stores": """
        CREATE TABLE v2_connector_stores (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            name varchar(100) NOT NULL,
            repository varchar(200) NOT NULL UNIQUE,
            private boolean NOT NULL DEFAULT false,
            catalog jsonb NOT NULL DEFAULT '[]'::jsonb,
            fetched_commit char(40),
            fetched_at timestamptz,
            created_at timestamptz NOT NULL DEFAULT now()
        );
        CREATE TABLE v2_connector_installations (
            connector_id varchar(64) PRIMARY KEY,
            store_id bigint NOT NULL REFERENCES v2_connector_stores(id) ON DELETE CASCADE,
            version varchar(32) NOT NULL,
            commit_sha char(40) NOT NULL,
            enabled boolean NOT NULL DEFAULT true,
            updated_at timestamptz NOT NULL DEFAULT now()
        );
    """,
    "0033_connector_rollback": """
        ALTER TABLE v2_connector_installations
            ADD COLUMN previous_version varchar(32),
            ADD COLUMN previous_commit char(40);
    """,
    "0034_connector_schema": """
        CREATE SCHEMA IF NOT EXISTS v2_connectors;
    """,
    "0035_search_settings": """
        CREATE TABLE v2_search_settings (
            singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
            complete_list_max integer NOT NULL DEFAULT 50
                CHECK (complete_list_max BETWEEN 5 AND 200),
            revision integer NOT NULL DEFAULT 0 CHECK (revision >= 0),
            updated_at timestamptz NOT NULL DEFAULT now()
        );
        INSERT INTO v2_search_settings (singleton) VALUES (true);
    """,
    "0036_basket_credits": """
        CREATE TABLE v2_basket_credits (
            user_id bigint PRIMARY KEY REFERENCES v2_users(id) ON DELETE CASCADE,
            balance integer NOT NULL DEFAULT 0 CHECK (balance >= 0),
            granted_on date,
            week_start date,
            week_granted integer NOT NULL DEFAULT 0 CHECK (week_granted >= 0),
            updated_at timestamptz NOT NULL DEFAULT now()
        );
    """,
    "0037_logs_and_stats": """
        -- Operational journal and counters. Rows hold event codes, numbers and
        -- values from fixed lists only: never names, addresses or free text.
        CREATE TABLE v2_logs (
            id bigserial PRIMARY KEY,
            at timestamptz NOT NULL DEFAULT now(),
            level smallint NOT NULL CHECK (level IN (10, 20, 30, 40)),
            source varchar(20) NOT NULL CHECK (source ~ '^[a-z_]{1,20}$'),
            event varchar(60) NOT NULL CHECK (event ~ '^[a-z_.]{1,60}$'),
            connector varchar(64) CHECK (connector ~ '^[a-z][a-z0-9_-]{1,63}$'),
            data jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(data) = 'object')
        );
        CREATE INDEX v2_logs_at_idx ON v2_logs (at DESC, id DESC);
        CREATE INDEX v2_logs_source_idx ON v2_logs (source, id DESC);
        CREATE INDEX v2_logs_connector_idx ON v2_logs (connector, id DESC) WHERE connector IS NOT NULL;
        CREATE TABLE v2_request_stats (
            bucket timestamptz NOT NULL,
            route varchar(200) NOT NULL,
            method varchar(10) NOT NULL,
            status_class smallint NOT NULL CHECK (status_class BETWEEN 1 AND 5),
            requests integer NOT NULL CHECK (requests > 0),
            duration_ms_sum bigint NOT NULL CHECK (duration_ms_sum >= 0),
            duration_ms_max integer NOT NULL CHECK (duration_ms_max >= 0),
            PRIMARY KEY (bucket, route, method, status_class)
        );
        CREATE TABLE v2_page_stats (
            bucket timestamptz NOT NULL,
            page varchar(40) NOT NULL,
            views integer NOT NULL CHECK (views >= 0),
            visits integer NOT NULL CHECK (visits >= 0),
            PRIMARY KEY (bucket, page)
        );
        -- Every price a connector saves is journaled, whatever connector code saved it.
        -- Logging must never block a price write, hence the swallowed errors.
        CREATE FUNCTION v2_log_connector_price() RETURNS trigger LANGUAGE plpgsql AS $fn$
        DECLARE installed text;
        BEGIN
            BEGIN
                SELECT i.connector_id INTO installed FROM v2_connector_installations i
                WHERE i.connector_id = NEW.source_provider
                   OR left(i.connector_id, length(NEW.source_provider) + 1) = NEW.source_provider || '_'
                ORDER BY (i.connector_id = NEW.source_provider) DESC, i.connector_id LIMIT 1;
                INSERT INTO v2_logs (level, source, event, connector, data) VALUES (
                    20, 'connector', 'connector.price.saved',
                    COALESCE(installed, CASE WHEN NEW.source_provider ~ '^[a-z][a-z0-9_-]{1,63}$'
                                             THEN NEW.source_provider END),
                    jsonb_build_object('product_id', NEW.product_id, 'store_id', NEW.store_id,
                                       'price_cents', round(NEW.price * 100)::int,
                                       'channel', NEW.sales_channel));
            EXCEPTION WHEN OTHERS THEN
                NULL;
            END;
            RETURN NEW;
        END
        $fn$;
        CREATE TRIGGER v2_connector_price_log AFTER INSERT ON v2_price_observations
            FOR EACH ROW WHEN (NEW.source = 'connector') EXECUTE FUNCTION v2_log_connector_price();
    """,
    "0038_store_product_status": """
        -- A product a retailer no longer sells at one store, for one sales channel. It says
        -- nothing about the product itself, its other stores or its price history.
        CREATE TABLE v2_store_product_status (
            product_id bigint NOT NULL REFERENCES v2_products(id) ON DELETE CASCADE,
            store_id bigint NOT NULL REFERENCES v2_stores(id) ON DELETE CASCADE,
            sales_channel varchar(16) NOT NULL CHECK (sales_channel IN ('in_store', 'drive', 'delivery')),
            status varchar(16) NOT NULL CHECK (status IN ('discontinued')),
            since timestamptz NOT NULL DEFAULT now(),
            checked_at timestamptz NOT NULL DEFAULT now(),
            PRIMARY KEY (product_id, store_id, sales_channel)
        );
        CREATE TABLE v2_availability_settings (
            singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
            recheck_days integer NOT NULL DEFAULT 30 CHECK (recheck_days BETWEEN 0 AND 365),
            revision integer NOT NULL DEFAULT 0 CHECK (revision >= 0),
            updated_at timestamptz NOT NULL DEFAULT now()
        );
        INSERT INTO v2_availability_settings (singleton) VALUES (true);
        -- The contract with connectors: they ask, mark and clear through these functions,
        -- so the rules (re-check delay, a newer price lifting the status) live in one place.
        CREATE FUNCTION v2_store_product_held(p_product bigint, p_store bigint, p_channel text)
        RETURNS boolean LANGUAGE sql STABLE AS $fn$
            SELECT EXISTS (
                SELECT 1 FROM v2_store_product_status s, v2_availability_settings c
                WHERE s.product_id = p_product AND s.store_id = p_store AND s.sales_channel = p_channel
                  AND (c.recheck_days = 0 OR s.checked_at + make_interval(days => c.recheck_days) > now())
                  AND NOT EXISTS (
                      SELECT 1 FROM v2_price_observations o
                      WHERE o.product_id = s.product_id AND o.store_id = s.store_id
                        AND o.sales_channel = s.sales_channel AND NOT o.superseded
                        AND o.merge_duplicate_of_id IS NULL AND o.observed_at > s.checked_at)
            )
        $fn$;
        CREATE FUNCTION v2_mark_store_product_discontinued(p_product bigint, p_store bigint, p_channel text)
        RETURNS void LANGUAGE sql AS $fn$
            INSERT INTO v2_store_product_status AS s (product_id, store_id, sales_channel, status)
            VALUES (p_product, p_store, p_channel, 'discontinued')
            ON CONFLICT (product_id, store_id, sales_channel) DO UPDATE SET
                checked_at = now(),
                since = CASE WHEN EXISTS (
                    SELECT 1 FROM v2_price_observations o
                    WHERE o.product_id = s.product_id AND o.store_id = s.store_id
                      AND o.sales_channel = s.sales_channel AND NOT o.superseded
                      AND o.merge_duplicate_of_id IS NULL AND o.observed_at > s.checked_at)
                    THEN now() ELSE s.since END
        $fn$;
        CREATE FUNCTION v2_clear_store_product_status(p_product bigint, p_store bigint, p_channel text)
        RETURNS void LANGUAGE sql AS $fn$
            DELETE FROM v2_store_product_status
            WHERE product_id = p_product AND store_id = p_store AND sales_channel = p_channel
        $fn$;
    """,
    "0039_price_credits": """
        -- Credits now pay for every price shown (product, group, ensemble, basket). The
        -- amounts are set by administrators; the old weekly cap is gone.
        CREATE TABLE v2_credit_settings (
            singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
            daily_grant integer NOT NULL DEFAULT 50 CHECK (daily_grant BETWEEN 0 AND 1000),
            hold_max integer NOT NULL DEFAULT 100 CHECK (hold_max BETWEEN 1 AND 10000),
            visitor_daily integer NOT NULL DEFAULT 10 CHECK (visitor_daily BETWEEN 0 AND 1000),
            revision integer NOT NULL DEFAULT 0 CHECK (revision >= 0),
            updated_at timestamptz NOT NULL DEFAULT now()
        );
        INSERT INTO v2_credit_settings (singleton) VALUES (true);
        -- Price views of visitors without an account, per network address and Paris day.
        -- The key is an HMAC of the address with the installation secret, never the address;
        -- rows older than yesterday are deleted as new ones are written.
        CREATE TABLE v2_visitor_credits (
            key char(64) PRIMARY KEY,
            day date NOT NULL,
            used integer NOT NULL CHECK (used >= 0)
        );
        CREATE INDEX v2_visitor_credits_day_idx ON v2_visitor_credits(day);
    """,
    "0040_contribution_credits": """
        -- Credits earned by contributions an administrator validated: no holding limit, no expiry,
        -- spent only once the daily credits are used up.
        ALTER TABLE v2_basket_credits ADD COLUMN bonus integer NOT NULL DEFAULT 0 CHECK (bonus >= 0);
        ALTER TABLE v2_credit_settings
            ADD COLUMN reward_price integer NOT NULL DEFAULT 5 CHECK (reward_price BETWEEN 0 AND 1000),
            ADD COLUMN reward_product integer NOT NULL DEFAULT 10 CHECK (reward_product BETWEEN 0 AND 1000),
            ADD COLUMN reward_recipe integer NOT NULL DEFAULT 10 CHECK (reward_recipe BETWEEN 0 AND 1000);
        -- One reward per validated contribution: what was earned, for what kind, and when.
        CREATE TABLE v2_credit_rewards (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            user_id bigint NOT NULL REFERENCES v2_users(id) ON DELETE CASCADE,
            kind varchar(16) NOT NULL CHECK (kind IN ('price', 'product', 'recipe')),
            contribution_id bigint NOT NULL,
            credits integer NOT NULL CHECK (credits > 0),
            created_at timestamptz NOT NULL DEFAULT now(),
            UNIQUE (kind, contribution_id)
        );
        CREATE INDEX v2_credit_rewards_user_idx ON v2_credit_rewards(user_id, created_at DESC);
    """,
    "0041_private_recipes": """
        -- A private recipe is seen by its author only: saved without review, never listed,
        -- cached offline or exported with public content. Publishing it goes through review.
        ALTER TABLE v2_recipes ADD COLUMN private boolean NOT NULL DEFAULT false;
        CREATE INDEX v2_private_recipes_author_idx ON v2_recipes(author_id, lower(title), id)
            WHERE private;
        -- Only public recipes change the revision the PWA watches, so a private save does not
        -- make every device download the public list again.
        DROP TRIGGER v2_recipes_pwa_version ON v2_recipes;
        CREATE TRIGGER v2_recipes_pwa_version_insert AFTER INSERT ON v2_recipes
            FOR EACH ROW WHEN (NOT NEW.private) EXECUTE FUNCTION v2_bump_pwa_version();
        CREATE TRIGGER v2_recipes_pwa_version_update AFTER UPDATE ON v2_recipes
            FOR EACH ROW WHEN (NOT OLD.private OR NOT NEW.private)
            EXECUTE FUNCTION v2_bump_pwa_version();
        CREATE TRIGGER v2_recipes_pwa_version_delete AFTER DELETE ON v2_recipes
            FOR EACH ROW WHEN (NOT OLD.private) EXECUTE FUNCTION v2_bump_pwa_version();
    """,
    "0042_shared_baskets": """
        -- A basket shared on purpose by its owner, edited live by the accounts that joined it
        -- through an invitation link. The personal basket stays on each device. A shared
        -- basket stays until its owner deletes it or deletes the account (ON DELETE CASCADE).
        -- The invitation is an HMAC of (id, invite_version) with the installation secret:
        -- nothing secret is stored, and a new version cancels the previous link.
        CREATE TABLE v2_shared_baskets (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            owner_id bigint NOT NULL REFERENCES v2_users(id) ON DELETE CASCADE,
            name varchar(80) NOT NULL CHECK (btrim(name) <> ''),
            invite_version integer NOT NULL DEFAULT 1 CHECK (invite_version > 0),
            revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
            created_at timestamptz NOT NULL DEFAULT now(),
            updated_at timestamptz NOT NULL DEFAULT now()
        );
        CREATE INDEX v2_shared_baskets_owner_idx ON v2_shared_baskets(owner_id);
        -- The owner is a member too.
        CREATE TABLE v2_shared_basket_members (
            basket_id bigint NOT NULL REFERENCES v2_shared_baskets(id) ON DELETE CASCADE,
            user_id bigint NOT NULL REFERENCES v2_users(id) ON DELETE CASCADE,
            joined_at timestamptz NOT NULL DEFAULT now(),
            PRIMARY KEY (basket_id, user_id)
        );
        CREATE INDEX v2_shared_basket_members_user_idx ON v2_shared_basket_members(user_id);
        CREATE TABLE v2_shared_basket_lines (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            basket_id bigint NOT NULL REFERENCES v2_shared_baskets(id) ON DELETE CASCADE,
            line_key varchar(400) NOT NULL,
            kind varchar(8) NOT NULL CHECK (kind IN ('product', 'group', 'scope')),
            product_id bigint,
            label varchar(200) NOT NULL CHECK (btrim(label) <> ''),
            department varchar(80),
            family varchar(80),
            quantity jsonb CHECK (quantity IS NULL OR jsonb_typeof(quantity) = 'object'),
            disabled boolean NOT NULL DEFAULT false,
            -- Lines a member added stay in the basket after the member leaves or deletes the
            -- account; only the link to that account goes.
            added_by bigint REFERENCES v2_users(id) ON DELETE SET NULL,
            created_at timestamptz NOT NULL DEFAULT now(),
            updated_at timestamptz NOT NULL DEFAULT now(),
            UNIQUE (basket_id, line_key),
            CHECK ((kind = 'product') = (product_id IS NOT NULL)),
            CHECK ((kind = 'scope') = (department IS NOT NULL AND family IS NOT NULL))
        );
        CREATE INDEX v2_shared_basket_lines_added_by_idx ON v2_shared_basket_lines(added_by)
            WHERE added_by IS NOT NULL;
    """,
    "0043_shared_basket_settings": """
        -- What every member sees the same way: store filters, quantities, price or unit price,
        -- stores switched off and the unit of each article. Validated by the API.
        ALTER TABLE v2_shared_baskets ADD COLUMN settings jsonb NOT NULL DEFAULT '{}'::jsonb
            CHECK (jsonb_typeof(settings) = 'object');
    """,
    "0044_saved_lists": """
        -- Shopping lists an account saved, to find them on its devices and offline. Kept until the
        -- account deletes them or deletes the account. `list_id` is chosen by the browser, so a list
        -- saved offline is stored once when it is sent, however many times it is retried.
        CREATE TABLE v2_saved_lists (
            user_id bigint NOT NULL REFERENCES v2_users(id) ON DELETE CASCADE,
            list_id uuid NOT NULL,
            name varchar(80) NOT NULL CHECK (btrim(name) <> ''),
            content jsonb NOT NULL CHECK (jsonb_typeof(content) = 'object'),
            checked jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(checked) = 'array'),
            revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
            created_at timestamptz NOT NULL DEFAULT now(),
            updated_at timestamptz NOT NULL DEFAULT now(),
            PRIMARY KEY (user_id, list_id)
        );
        CREATE INDEX v2_saved_lists_recent_idx ON v2_saved_lists(user_id, updated_at DESC);
    """,
    "0045_drop_saved_lists": """
        -- A shopping list is now always the live view of a basket: saved copies are no longer kept.
        DROP TABLE v2_saved_lists;
    """,
    "0046_demo_basket": """
        -- The demo basket of the home page, saved by an administrator from a basket: its articles, its
        -- settings and the prices read when it was saved, shown to anyone. One row at most; without
        -- it, the app shows its own fictional example. Nothing in it points to an account.
        CREATE TABLE v2_demo_basket (
            id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
            title varchar(80) NOT NULL CHECK (btrim(title) <> ''),
            content jsonb NOT NULL CHECK (jsonb_typeof(content) = 'object'),
            saved_at timestamptz NOT NULL DEFAULT now()
        );
    """,
    "0047_shared_basket_text_and_prices": """
        -- A basket line can be free text (an article not in the catalogue yet), to be replaced later.
        ALTER TABLE v2_shared_basket_lines DROP CONSTRAINT v2_shared_basket_lines_kind_check,
            ADD CONSTRAINT v2_shared_basket_lines_kind_check CHECK (kind IN ('product', 'group', 'scope', 'text'));
        -- The prices a member fetched for a shared basket, with that member's credits: every member,
        -- and anyone opening its link, sees them without paying again. One result per basket, replaced
        -- by the next fetch and deleted with the basket.
        CREATE TABLE v2_shared_basket_prices (
            basket_id bigint PRIMARY KEY REFERENCES v2_shared_baskets(id) ON DELETE CASCADE,
            content jsonb NOT NULL CHECK (jsonb_typeof(content) = 'object'),
            fetched_at timestamptz NOT NULL DEFAULT now(),
            fetched_by bigint REFERENCES v2_users(id) ON DELETE SET NULL
        );
        CREATE INDEX v2_shared_basket_prices_fetched_by_idx ON v2_shared_basket_prices(fetched_by)
            WHERE fetched_by IS NOT NULL;
    """,
    "0048_online_stores": """
        -- An online platform (Amazon, for example) has no shop address: it delivers everywhere, so
        -- basket comparisons keep it whatever the city or department filters.
        ALTER TABLE v2_stores ADD COLUMN online boolean NOT NULL DEFAULT false;
    """,
    "0049_shared_basket_selections": """
        -- A selection combines parts of the catalogue (products, groups, ensembles, families,
        -- departments) into one basket line; what it includes is kept in `spec`.
        ALTER TABLE v2_shared_basket_lines ALTER COLUMN kind TYPE varchar(12),
            DROP CONSTRAINT v2_shared_basket_lines_kind_check,
            ADD CONSTRAINT v2_shared_basket_lines_kind_check
                CHECK (kind IN ('product', 'group', 'scope', 'text', 'selection')),
            ADD COLUMN spec jsonb CHECK (spec IS NULL OR jsonb_typeof(spec) = 'object'),
            ADD CONSTRAINT v2_shared_basket_lines_selection_spec CHECK ((kind = 'selection') = (spec IS NOT NULL));
    """,
    "0050_open_food_facts_in_browser": """
        -- Open Food Facts is read by the visitor's browser when needed; the server keeps none of it.
        DROP TABLE v2_product_off_snapshots;
        DROP TABLE v2_off_refresh_queue;
        DROP TABLE v2_off_rate_events;
        -- Product sheets keep only the identifying facts a contributor copied (name, brand, quantity,
        -- barcode). Composition, Nutri-Score and NOVA recorded as copied from Open Food Facts are cleared,
        -- in products, drafts and their history; values typed by contributors stay.
        CREATE FUNCTION pg_temp.v2_without_off_copies(data jsonb) RETURNS jsonb AS $$
            SELECT CASE
                WHEN data IS NULL OR coalesce(jsonb_typeof(data->'off_source'->'fields'), '') <> 'array'
                     OR NOT coalesce(data->'off_source'->'fields' ?| ARRAY['composition', 'nutriscore', 'nova'], false)
                THEN data
                ELSE data
                    || CASE WHEN data->'off_source'->'fields' ? 'composition'
                            THEN '{"composition": ""}'::jsonb ELSE '{}'::jsonb END
                    || CASE WHEN data->'off_source'->'fields' ? 'nutriscore'
                            THEN '{"nutriscore": "", "nutriscore_version": ""}'::jsonb ELSE '{}'::jsonb END
                    || CASE WHEN data->'off_source'->'fields' ? 'nova'
                            THEN '{"nova": ""}'::jsonb ELSE '{}'::jsonb END
                    || CASE WHEN data->'off_source'->'fields' ?| ARRAY['nutriscore', 'nova']
                            THEN '{"nutrition_checked_at": null}'::jsonb ELSE '{}'::jsonb END
                    || jsonb_build_object('off_source', (
                        SELECT CASE WHEN count(*) = 0 THEN 'null'::jsonb
                                    ELSE jsonb_set(data->'off_source', '{fields}', jsonb_agg(field)) END
                        FROM jsonb_array_elements(data->'off_source'->'fields') field
                        WHERE field #>> '{}' IN ('name', 'brand', 'quantity', 'ean')))
            END
        $$ LANGUAGE sql IMMUTABLE;
        UPDATE v2_products SET data = pg_temp.v2_without_off_copies(data)
            WHERE data->'off_source'->'fields' ?| ARRAY['composition', 'nutriscore', 'nova'];
        UPDATE v2_product_drafts SET data = pg_temp.v2_without_off_copies(data)
            WHERE data->'off_source'->'fields' ?| ARRAY['composition', 'nutriscore', 'nova'];
        UPDATE v2_product_events SET after_data = pg_temp.v2_without_off_copies(after_data),
                before_data = pg_temp.v2_without_off_copies(before_data)
            WHERE after_data->'off_source'->'fields' ?| ARRAY['composition', 'nutriscore', 'nova']
               OR before_data->'off_source'->'fields' ?| ARRAY['composition', 'nutriscore', 'nova'];
        DROP FUNCTION pg_temp.v2_without_off_copies(jsonb);
    """,
    "0051_barcode_products": """
        -- A product known only by its barcode: created on demand when someone uses an Open Food
        -- Facts product we do not have (adds it to a basket, records a price), so that prices can
        -- point to it. Everything else about it is read from Open Food Facts by the browser.
        ALTER TABLE v2_products ADD COLUMN off_reference boolean NOT NULL DEFAULT false;
        -- When it was last used, apart from the row so that a use does not change the product.
        CREATE TABLE v2_product_reference_uses (
            product_id bigint PRIMARY KEY REFERENCES v2_products(id) ON DELETE CASCADE,
            last_used_at timestamptz NOT NULL DEFAULT now()
        );
        CREATE INDEX v2_product_reference_uses_last_idx ON v2_product_reference_uses(last_used_at);
        -- How long an unused barcode-only product with nothing on our side is kept (0: forever).
        CREATE TABLE v2_product_reference_settings (
            singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
            unused_days integer NOT NULL DEFAULT 90 CHECK (unused_days BETWEEN 0 AND 3650),
            revision integer NOT NULL DEFAULT 0 CHECK (revision >= 0),
            updated_at timestamptz NOT NULL DEFAULT now()
        );
        INSERT INTO v2_product_reference_settings (singleton) VALUES (true);
        -- Lookups by barcode and by previous version use indexes from now on.
        CREATE INDEX v2_products_ean_idx ON v2_products (lpad(data->>'ean', 14, '0')) WHERE data->>'ean' <> '';
        CREATE INDEX v2_products_predecessor_idx ON v2_products (predecessor_id) WHERE predecessor_id IS NOT NULL;
        -- Barcode-only products are not part of the catalogue the devices keep offline: creating
        -- or removing one does not make every device download the catalogue again.
        DROP TRIGGER v2_products_pwa_version ON v2_products;
        CREATE TRIGGER v2_products_pwa_version_insert AFTER INSERT ON v2_products
            FOR EACH ROW WHEN (NOT NEW.off_reference) EXECUTE FUNCTION v2_bump_pwa_version();
        CREATE TRIGGER v2_products_pwa_version_update AFTER UPDATE ON v2_products
            FOR EACH ROW WHEN (NOT OLD.off_reference OR NOT NEW.off_reference)
            EXECUTE FUNCTION v2_bump_pwa_version();
        CREATE TRIGGER v2_products_pwa_version_delete AFTER DELETE ON v2_products
            FOR EACH ROW WHEN (NOT OLD.off_reference) EXECUTE FUNCTION v2_bump_pwa_version();
    """,
    "0052_extension_connectors": """
        -- The installation can be several revisions behind the fetched catalogue.
        ALTER TABLE v2_connector_installations ADD COLUMN kind text NOT NULL DEFAULT 'server'
            CHECK (kind IN ('server', 'extension'));

        CREATE TABLE v2_extension_budget (
            user_id bigint PRIMARY KEY REFERENCES v2_users(id) ON DELETE CASCADE,
            budget_day date NOT NULL,
            requested integer NOT NULL
        );
        -- A browser is an untrusted source. Keep its temporary offers separate from public history.
        CREATE TABLE v2_extension_prices (
            id bigserial PRIMARY KEY,
            product_id bigint NOT NULL REFERENCES v2_products(id) ON DELETE CASCADE,
            store_id bigint NOT NULL REFERENCES v2_stores(id) ON DELETE CASCADE,
            sales_channel text NOT NULL,
            connector_id text NOT NULL REFERENCES v2_connector_installations(connector_id) ON DELETE CASCADE,
            revision char(40) NOT NULL,
            adapter text NOT NULL,
            store_key text NOT NULL,
            ean text NOT NULL,
            lease uuid UNIQUE,
            requested_by bigint REFERENCES v2_users(id) ON DELETE CASCADE,
            expires_at timestamptz NOT NULL,
            price numeric(7,2) CHECK (price > 0 AND price < 10000),
            available boolean,
            observed_at timestamptz,
            UNIQUE(product_id, store_id, sales_channel)
        );
        CREATE INDEX v2_extension_prices_expiry ON v2_extension_prices(expires_at);
        CREATE INDEX v2_extension_prices_store ON v2_extension_prices(store_id);
    """,
}


def ssl_option(config: dict) -> bool | str | ssl.SSLContext:
    mode = config["tls_mode"]
    if mode == "disable":
        return False
    if mode == "require":
        return "require"
    if mode == "verify-full":
        if config.get("provider") == "supabase":
            return ssl.create_default_context(cafile="/certs/supabase-ca.crt")
        if config.get("host") == "db":
            return ssl.create_default_context(cafile="/certs/server.crt")
        return ssl.create_default_context()
    raise ValueError("Unsupported V2 TLS mode")


async def connect_v2(config: dict) -> asyncpg.Connection:
    return await asyncpg.connect(
        host=config["host"],
        port=config["port"],
        user=config["username"],
        password=config["password"],
        database=config["database"],
        ssl=ssl_option(config),
        timeout=8,
    )


# Supabase publishes the public schema through its Data API and lets the anon and authenticated roles use
# new tables. Price Checker only uses its database connection, so its tables are closed to those roles.
# Row level security without a policy refuses every role except the table's owner, which is why this only
# runs where those roles exist: the bundled PostgreSQL runs the application under a limited role that does
# not own the tables, and would lose access to them. Only tables owned by the connected role are touched,
# and row level security is switched on once, because it locks the table.
_CLOSE_TO_DATA_API = """
DO $$
DECLARE item record;
BEGIN
    IF to_regrole('anon') IS NULL OR to_regrole('authenticated') IS NULL THEN
        RETURN;
    END IF;
    FOR item IN
        SELECT c.oid::regclass AS name, c.relkind, c.relrowsecurity
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND starts_with(c.relname, 'v2_') AND c.relkind IN ('r', 'p', 'S')
            AND pg_get_userbyid(c.relowner) = current_user
    LOOP
        IF item.relkind = 'S' THEN
            EXECUTE format('REVOKE ALL PRIVILEGES ON SEQUENCE %s FROM PUBLIC, anon, authenticated', item.name);
        ELSE
            IF NOT item.relrowsecurity THEN
                EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', item.name);
            END IF;
            EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE %s FROM PUBLIC, anon, authenticated', item.name);
        END IF;
    END LOOP;
END $$;
"""


async def migrate_v2(config: dict) -> list[str]:
    """Apply only missing migrations, serializing concurrent first-run attempts."""
    connection = await connect_v2(config)
    applied = []
    try:
        async with connection.transaction():
            await connection.execute("SELECT pg_advisory_xact_lock(6782732671)")
            await connection.execute(
                """
                CREATE TABLE IF NOT EXISTS v2_schema_migrations (
                    version text PRIMARY KEY,
                    applied_at timestamptz NOT NULL DEFAULT now()
                )
                """
            )
            for version, ddl in MIGRATIONS.items():
                exists = await connection.fetchval(
                    "SELECT EXISTS(SELECT 1 FROM v2_schema_migrations "
                    "WHERE version=$1)",
                    version,
                )
                if not exists:
                    await connection.execute(ddl)
                    if version == "0027_catalogue_hierarchy":
                        # Run once, inside the migration transaction, using only
                        # already-published local data. No OFF traffic at upgrade.
                        rows = await connection.fetch(
                            "SELECT lower(COALESCE(NULLIF(btrim(p.data->>'group'),''),'Sans groupe')) "
                            "AS group_key,p.data FROM v2_products p "
                            "WHERE NOT EXISTS (SELECT 1 FROM v2_content_withdrawals w "
                            "WHERE w.kind='product' AND w.content_id=p.id) "
                            "AND NOT EXISTS (SELECT 1 FROM v2_products next "
                            "WHERE next.predecessor_id=p.id) "
                            "AND NOT EXISTS (SELECT 1 FROM v2_content_merges m "
                            "WHERE m.kind='product' AND m.from_id=p.id)"
                        )
                        groups: dict[str, tuple[str, list[str]]] = {}
                        for row in rows:
                            data = json.loads(row["data"])
                            group = (data.get("group") or "").strip() or "Sans groupe"
                            key = row["group_key"]
                            if key not in groups:
                                groups[key] = (group, [])
                            tags = data.get("tags")
                            if isinstance(tags, list):
                                groups[key][1].extend(tag for tag in tags if isinstance(tag, str))
                        for key, (group, tags) in groups.items():
                            department, family, source = default_classification(group, tags)
                            await connection.execute(
                                "INSERT INTO v2_catalogue_classifications "
                                "(group_key,group_name,department,family,source) "
                                "VALUES($1,$2,$3,$4,$5)",
                                key, group, department, family, source,
                            )
                    if version == "0028_catalogue_comparison_scopes":
                        # Curated local names only. Existing manually edited
                        # department/family labels remain authoritative.
                        rows = await connection.fetch(
                            "SELECT group_key,group_name,family FROM v2_catalogue_classifications"
                        )
                        for row in rows:
                            scope = default_comparison_scope(row["group_name"], row["family"])
                            if scope:
                                await connection.execute(
                                    "UPDATE v2_catalogue_classifications "
                                    "SET comparison_scope=$2 WHERE group_key=$1",
                                    row["group_key"], scope,
                                )
                    await connection.execute(
                        "INSERT INTO v2_schema_migrations(version) VALUES($1)", version
                    )
                    applied.append(version)
            # At every run, so that a new install, an existing database and any table added later are covered.
            await connection.execute(_CLOSE_TO_DATA_API)
            if applied and await connection.fetchval("SELECT to_regclass('v2_logs') IS NOT NULL"):
                from app.services.v2_logbook import log_event

                await log_event(connection, "system.migrated", count=len(applied), latest=applied[-1])
    finally:
        await connection.close()
    return applied


if __name__ == "__main__":
    from app.api.v2.setup import _read_config

    async def main() -> None:
        config = _read_config()
        if config is None:
            raise SystemExit("V2 database is not configured")
        applied = await migrate_v2(config)
        print("V2 migrations applied: " + (", ".join(applied) or "none"))

    asyncio.run(main())
