--
-- PostgreSQL database dump
--


-- Dumped from database version 16.15 (Ubuntu 16.15-0ubuntu0.24.04.1)
-- Dumped by pg_dump version 16.15 (Ubuntu 16.15-0ubuntu0.24.04.1)

SET LOCAL check_function_bodies = false;

--
-- Name: public; Type: SCHEMA; Schema: -; Owner: -
--

-- *not* creating schema, since initdb creates it


--
-- Name: SCHEMA public; Type: COMMENT; Schema: -; Owner: -
--

COMMENT ON SCHEMA public IS '';


--
-- Name: btree_gist; Type: EXTENSION; Schema: -; Owner: -
--

CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA public;


--
-- Name: EXTENSION btree_gist; Type: COMMENT; Schema: -; Owner: -
--

COMMENT ON EXTENSION btree_gist IS 'support for indexing common datatypes in GiST';


--
-- Name: vector; Type: EXTENSION; Schema: -; Owner: -
--

CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;


--
-- Name: EXTENSION vector; Type: COMMENT; Schema: -; Owner: -
--

COMMENT ON EXTENSION vector IS 'vector data type and ivfflat and hnsw access methods';


--
-- Name: update_updated_at_column(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.update_updated_at_column() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    NEW.updated_at = CURRENT_TIMESTAMP;
    RETURN NEW;
END;
$$;




--
-- Name: audit_logs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.audit_logs (
    id integer NOT NULL,
    organization_id integer NOT NULL,
    action character varying(50) NOT NULL,
    entity_type character varying(20) NOT NULL,
    entity_id integer NOT NULL,
    user_id character varying(255),
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    description text,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);


--
-- Name: TABLE audit_logs; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.audit_logs IS 'Audit trail for cancellation and refund actions';


--
-- Name: COLUMN audit_logs.action; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.audit_logs.action IS 'Action type: booking_cancelled, booking_refunded, refund_processed, refund_failed, cancellation_updated';


--
-- Name: COLUMN audit_logs.entity_type; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.audit_logs.entity_type IS 'Entity type: booking, cancellation, refund';


--
-- Name: COLUMN audit_logs.entity_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.audit_logs.entity_id IS 'ID of the entity (booking_id, cancellation_id, etc.)';


--
-- Name: COLUMN audit_logs.user_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.audit_logs.user_id IS 'Clerk user ID who performed the action';


--
-- Name: audit_logs_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.audit_logs_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: audit_logs_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.audit_logs_id_seq OWNED BY public.audit_logs.id;


--
-- Name: availability_settings; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.availability_settings (
    id uuid NOT NULL,
    organization_id integer NOT NULL,
    config jsonb NOT NULL,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);


--
-- Name: billing_subscriptions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.billing_subscriptions (
    id integer NOT NULL,
    organization_id integer NOT NULL,
    provider character varying(50) NOT NULL,
    bank_account character varying(255),
    sort_code character varying(50),
    plan character varying(50),
    is_active boolean DEFAULT true NOT NULL,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP
);


--
-- Name: billing_subscriptions_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.billing_subscriptions_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: billing_subscriptions_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.billing_subscriptions_id_seq OWNED BY public.billing_subscriptions.id;


--
-- Name: bookings; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.bookings (
    id integer NOT NULL,
    organization_id integer NOT NULL,
    customer_id integer NOT NULL,
    catalog_item_id integer NOT NULL,
    booking_type character varying(20) NOT NULL,
    status character varying(20) NOT NULL,
    starts_at timestamp with time zone NOT NULL,
    ends_at timestamp with time zone NOT NULL,
    total_amount numeric(12,2) DEFAULT 0.00 NOT NULL,
    paid_amount numeric(12,2) DEFAULT 0.00 NOT NULL,
    balance_due numeric(12,2) DEFAULT 0.00 NOT NULL,
    notes text,
    meta jsonb DEFAULT '{}'::jsonb NOT NULL,
    staff_id integer,
    room_id integer,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    booking_code character varying(50),
    created_by character varying(255),
    updated_by character varying(255),
    booking_subject jsonb,
    refund_balance_verified boolean DEFAULT false NOT NULL,
    CONSTRAINT bookings_balance_consistency CHECK ((balance_due = (total_amount - paid_amount))),
    CONSTRAINT bookings_balance_due_check CHECK ((balance_due >= (0)::numeric)),
    CONSTRAINT bookings_booking_type_check CHECK (((booking_type)::text = ANY ((ARRAY['service'::character varying, 'room'::character varying])::text[]))),
    CONSTRAINT bookings_check CHECK ((ends_at > starts_at)),
    CONSTRAINT bookings_check1 CHECK ((((booking_type)::text = 'service'::text) OR (staff_id IS NULL))),
    CONSTRAINT bookings_check2 CHECK ((((booking_type)::text = 'room'::text) OR (room_id IS NULL))),
    CONSTRAINT bookings_check3 CHECK ((((booking_type)::text <> 'service'::text) OR (staff_id IS NOT NULL))),
    CONSTRAINT bookings_check4 CHECK ((((booking_type)::text <> 'room'::text) OR (room_id IS NOT NULL))),
    CONSTRAINT bookings_paid_amount_check CHECK ((paid_amount >= (0)::numeric)),
    CONSTRAINT bookings_total_amount_check CHECK ((total_amount >= (0)::numeric))
);


--
-- Name: bookings_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.bookings_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: bookings_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.bookings_id_seq OWNED BY public.bookings.id;


--
-- Name: cancellations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.cancellations (
    id integer NOT NULL,
    organization_id integer NOT NULL,
    booking_type character varying(20) DEFAULT 'service'::character varying NOT NULL,
    booking_id integer NOT NULL,
    cancellation_type character varying(20) NOT NULL,
    reason text,
    cancelled_at timestamp with time zone NOT NULL,
    notes text,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    refund_amount numeric(10,2) DEFAULT 0.00 NOT NULL,
    refund_status character varying(20) DEFAULT 'not_applicable'::character varying NOT NULL,
    processed_at timestamp without time zone,
    refund_amount_minor bigint DEFAULT 0 NOT NULL,
    refund_currency character varying(10),
    processor_ref character varying(255),
    created_by character varying(255),
    updated_by character varying(255),
    CONSTRAINT cancellations_booking_type_check CHECK (((booking_type)::text = ANY ((ARRAY['appointment'::character varying, 'service'::character varying, 'room'::character varying])::text[]))),
    CONSTRAINT cancellations_refund_status_check CHECK (((refund_status)::text = ANY ((ARRAY['not_applicable'::character varying, 'pending'::character varying, 'processed'::character varying, 'failed'::character varying])::text[])))
);


--
-- Name: cancellations_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.cancellations_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: cancellations_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.cancellations_id_seq OWNED BY public.cancellations.id;


--
-- Name: catalog_items; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.catalog_items (
    id integer NOT NULL,
    organization_id integer NOT NULL,
    type character varying(20) NOT NULL,
    name character varying(255) NOT NULL,
    config jsonb DEFAULT '{}'::jsonb NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    canonical_key character varying(255),
    CONSTRAINT catalog_items_type_check CHECK (((type)::text = ANY ((ARRAY['service'::character varying, 'reservation'::character varying])::text[])))
);


--
-- Name: catalog_items_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.catalog_items_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: catalog_items_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.catalog_items_id_seq OWNED BY public.catalog_items.id;


--
-- Name: customers; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.customers (
    id integer NOT NULL,
    organization_id integer NOT NULL,
    name character varying(255) NOT NULL,
    email character varying(255),
    phone character varying(50),
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    dob date,
    meta jsonb DEFAULT '{}'::jsonb NOT NULL
);


--
-- Name: customers_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.customers_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: customers_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.customers_id_seq OWNED BY public.customers.id;


--
-- Name: service_refund_operations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.service_refund_operations (
    id integer NOT NULL,
    receipt_id integer NOT NULL,
    organization_id integer NOT NULL,
    booking_id integer NOT NULL,
    cancellation_id integer,
    amount_minor bigint NOT NULL,
    currency character varying(3) NOT NULL,
    method character varying(50) NOT NULL,
    notes text,
    updated_by character varying(255),
    payment_id integer,
    provider_key uuid DEFAULT gen_random_uuid() NOT NULL,
    stripe_account character varying(255),
    stripe_payment_intent_id character varying(255),
    stripe_charge_id character varying(255),
    provider_ref character varying(255),
    status character varying(20) NOT NULL,
    created_at timestamp without time zone DEFAULT now() NOT NULL,
    processed_at timestamp without time zone,
    CONSTRAINT service_refund_operations_amount_minor_check CHECK (((amount_minor > 0) AND (amount_minor <= '9999999999'::bigint))),
    CONSTRAINT service_refund_operations_status_check CHECK (((status)::text = ANY ((ARRAY['pending'::character varying, 'processed'::character varying, 'failed'::character varying])::text[])))
);


--
-- Name: dashboard_refund_records; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.dashboard_refund_records AS
 SELECT cancellations.id,
    cancellations.organization_id,
    cancellations.booking_type,
    cancellations.booking_id,
    cancellations.cancellation_type,
    cancellations.refund_amount,
    cancellations.refund_amount_minor,
    cancellations.refund_currency,
    cancellations.refund_status,
    cancellations.processor_ref AS refund_method,
    cancellations.processor_ref,
    cancellations.notes,
    cancellations.processed_at,
    cancellations.updated_by,
    cancellations.cancelled_at AS submitted_at,
        CASE
            WHEN ((cancellations.booking_type)::text = 'service'::text) THEN COALESCE((cancellations.processed_at)::timestamp with time zone, cancellations.cancelled_at)
            ELSE cancellations.cancelled_at
        END AS transaction_at
   FROM public.cancellations
  WHERE (((cancellations.booking_type)::text <> 'service'::text) OR ((cancellations.refund_status)::text = ANY ((ARRAY['processed'::character varying, 'failed'::character varying])::text[])) OR (cancellations.refund_amount_minor <> 0) OR (cancellations.refund_amount <> (0)::numeric) OR (cancellations.processor_ref IS NOT NULL))
UNION ALL
 SELECT (- service_refund_operations.id) AS id,
    service_refund_operations.organization_id,
    'service'::character varying AS booking_type,
    service_refund_operations.booking_id,
    NULL::character varying AS cancellation_type,
    ((service_refund_operations.amount_minor)::numeric / (100)::numeric) AS refund_amount,
    service_refund_operations.amount_minor AS refund_amount_minor,
    service_refund_operations.currency AS refund_currency,
    service_refund_operations.status AS refund_status,
    service_refund_operations.method AS refund_method,
    service_refund_operations.provider_ref AS processor_ref,
    service_refund_operations.notes,
    service_refund_operations.processed_at,
    service_refund_operations.updated_by,
    service_refund_operations.created_at AS submitted_at,
    COALESCE(service_refund_operations.processed_at, service_refund_operations.created_at) AS transaction_at
   FROM public.service_refund_operations;


--
-- Name: faq_answers; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.faq_answers (
    id integer NOT NULL,
    organization_id integer NOT NULL,
    faq_template_id integer,
    question text NOT NULL,
    answer text NOT NULL,
    category character varying(100),
    display_order integer DEFAULT 0,
    is_visible boolean DEFAULT true NOT NULL,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    answer_variants jsonb DEFAULT '[]'::jsonb NOT NULL,
    tone character varying(50),
    emoji_level character varying(20),
    embedding public.vector(768)
);


--
-- Name: faq_answers_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.faq_answers_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: faq_answers_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.faq_answers_id_seq OWNED BY public.faq_answers.id;


--
-- Name: faq_templates; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.faq_templates (
    id integer NOT NULL,
    question text NOT NULL,
    scope character varying(20) NOT NULL,
    category character varying(100),
    business_category character varying(100),
    display_order integer DEFAULT 0,
    is_active boolean DEFAULT true NOT NULL,
    placeholder_hint text,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);


--
-- Name: faq_templates_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.faq_templates_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: faq_templates_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.faq_templates_id_seq OWNED BY public.faq_templates.id;


--
-- Name: holidays; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.holidays (
    id integer NOT NULL,
    organization_id integer NOT NULL,
    date date NOT NULL,
    notes text,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP
);


--
-- Name: holidays_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.holidays_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: holidays_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.holidays_id_seq OWNED BY public.holidays.id;


--
-- Name: idempotency_records; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.idempotency_records (
    id integer NOT NULL,
    organization_id integer NOT NULL,
    operation character varying(64) NOT NULL,
    idempotency_key character varying(255) NOT NULL,
    request_fingerprint character varying(64) NOT NULL,
    status character varying(20) DEFAULT 'processing'::character varying NOT NULL,
    response jsonb,
    created_at timestamp without time zone DEFAULT now() NOT NULL,
    updated_at timestamp without time zone DEFAULT now() NOT NULL,
    CONSTRAINT idempotency_records_status_check CHECK (((status)::text = ANY ((ARRAY['processing'::character varying, 'completed'::character varying, 'failed'::character varying])::text[])))
);


--
-- Name: TABLE idempotency_records; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.idempotency_records IS 'Stores replayable results for idempotent Core mutations (e.g. booking.cancel)';


--
-- Name: idempotency_records_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.idempotency_records_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: idempotency_records_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.idempotency_records_id_seq OWNED BY public.idempotency_records.id;


--
-- Name: knowledge_chunks; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.knowledge_chunks (
    id integer NOT NULL,
    org_id integer NOT NULL,
    source_type character varying(20) NOT NULL,
    source_id integer NOT NULL,
    content text NOT NULL,
    embedding public.vector(512) NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT knowledge_chunks_source_type_check CHECK (((source_type)::text = ANY ((ARRAY['document'::character varying, 'qa'::character varying, 'service'::character varying, 'room'::character varying])::text[])))
);


--
-- Name: knowledge_chunks_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.knowledge_chunks_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: knowledge_chunks_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.knowledge_chunks_id_seq OWNED BY public.knowledge_chunks.id;


--
-- Name: knowledge_documents; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.knowledge_documents (
    id integer NOT NULL,
    org_id integer NOT NULL,
    name character varying(255) NOT NULL,
    file_url text NOT NULL,
    file_type character varying(20) NOT NULL,
    file_size_bytes integer NOT NULL,
    status character varying(20) DEFAULT 'pending'::character varying NOT NULL,
    error text,
    chunk_count integer,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT knowledge_documents_file_type_check CHECK (((file_type)::text = ANY ((ARRAY['pdf'::character varying, 'docx'::character varying, 'txt'::character varying])::text[]))),
    CONSTRAINT knowledge_documents_status_check CHECK (((status)::text = ANY ((ARRAY['pending'::character varying, 'processing'::character varying, 'indexed'::character varying, 'failed'::character varying])::text[])))
);


--
-- Name: knowledge_documents_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.knowledge_documents_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: knowledge_documents_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.knowledge_documents_id_seq OWNED BY public.knowledge_documents.id;


--
-- Name: normalization_config; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.normalization_config (
    id text NOT NULL,
    scope text NOT NULL,
    version text NOT NULL,
    config_json jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    CONSTRAINT check_global_id CHECK ((((scope = 'global'::text) AND (id = 'global'::text)) OR ((scope = 'tenant'::text) AND (id <> 'global'::text)))),
    CONSTRAINT normalization_config_scope_check CHECK ((scope = ANY (ARRAY['tenant'::text, 'global'::text])))
);


--
-- Name: TABLE normalization_config; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.normalization_config IS 'Stores normalization configuration rules per tenant or globally';


--
-- Name: COLUMN normalization_config.id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.normalization_config.id IS 'Primary key: org_id for tenant scope, or ''global'' for global scope';


--
-- Name: COLUMN normalization_config.scope; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.normalization_config.scope IS 'Scope type: ''tenant'' for org-specific configs, ''global'' for system-wide configs';


--
-- Name: COLUMN normalization_config.version; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.normalization_config.version IS 'Version identifier (e.g., v1, v2)';


--
-- Name: COLUMN normalization_config.config_json; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.normalization_config.config_json IS 'JSONB field storing normalization rules and configuration';


--
-- Name: COLUMN normalization_config.created_at; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.normalization_config.created_at IS 'Timestamp when the record was created';


--
-- Name: COLUMN normalization_config.updated_at; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.normalization_config.updated_at IS 'Timestamp when the record was last updated';


--
-- Name: organization_members; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.organization_members (
    id integer NOT NULL,
    organization_id integer NOT NULL,
    clerk_user_id character varying(255) NOT NULL,
    role character varying(50) DEFAULT 'member'::character varying NOT NULL,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);


--
-- Name: organization_members_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.organization_members_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: organization_members_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.organization_members_id_seq OWNED BY public.organization_members.id;


--
-- Name: organizations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.organizations (
    id integer NOT NULL,
    clerk_org_id character varying(255),
    user_id character varying(255) NOT NULL,
    business_type character varying(20),
    business_name character varying(255) NOT NULL,
    first_name character varying(100),
    last_name character varying(100),
    business_address text,
    business_phone character varying(50),
    business_about text,
    country character(2),
    current_onboarding_step character varying(50),
    onboarding_completed_at timestamp without time zone,
    stripe_customer_id character varying(255),
    stripe_subscription_id character varying(255),
    stripe_subscription_price_id character varying(255),
    stripe_subscription_status character varying(255),
    stripe_subscription_current_period_end bigint,
    stripe_connect_account_id character varying(255),
    stripe_connect_account_status character varying(50),
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    booking_code_prefix character varying(10),
    next_booking_number integer DEFAULT 1 NOT NULL,
    business_category_id character varying(100),
    timezone character varying(100)
);


--
-- Name: organizations_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.organizations_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: organizations_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.organizations_id_seq OWNED BY public.organizations.id;


--
-- Name: payment_options_settings; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.payment_options_settings (
    id uuid NOT NULL,
    organization_id integer NOT NULL,
    config jsonb NOT NULL,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);


--
-- Name: payments; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.payments (
    id integer NOT NULL,
    organization_id integer NOT NULL,
    booking_type character varying(20) DEFAULT 'service'::character varying NOT NULL,
    booking_id integer NOT NULL,
    amount numeric(10,2) NOT NULL,
    payment_method character varying(50),
    payment_date timestamp with time zone NOT NULL,
    reference character varying(255),
    notes text,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    currency character varying(10),
    amount_minor bigint DEFAULT 0 NOT NULL,
    stripe_payment_intent_id character varying(255),
    stripe_charge_id character varying(255),
    status character varying(20) DEFAULT 'succeeded'::character varying,
    raw jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_by character varying(255),
    updated_by character varying(255),
    CONSTRAINT payments_booking_type_check CHECK (((booking_type)::text = ANY ((ARRAY['appointment'::character varying, 'service'::character varying, 'room'::character varying])::text[])))
);


--
-- Name: payments_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.payments_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: payments_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.payments_id_seq OWNED BY public.payments.id;


--
-- Name: service_refund_operations_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.service_refund_operations_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: service_refund_operations_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.service_refund_operations_id_seq OWNED BY public.service_refund_operations.id;


--
-- Name: staff; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.staff (
    id integer NOT NULL,
    organization_id integer NOT NULL,
    name character varying(255) NOT NULL,
    role character varying(100) NOT NULL,
    work_start_time time without time zone,
    work_end_time time without time zone,
    break_start_time time without time zone,
    break_end_time time without time zone,
    is_available boolean DEFAULT true NOT NULL,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP
);


--
-- Name: staff_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.staff_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: staff_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.staff_id_seq OWNED BY public.staff.id;


--
-- Name: staff_leave; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.staff_leave (
    id integer NOT NULL,
    staff_id integer NOT NULL,
    start_date date NOT NULL,
    end_date date NOT NULL,
    notes text,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP
);


--
-- Name: staff_leave_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.staff_leave_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: staff_leave_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.staff_leave_id_seq OWNED BY public.staff_leave.id;


--
-- Name: staff_services; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.staff_services (
    id integer NOT NULL,
    staff_id integer NOT NULL,
    service_id integer NOT NULL,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP
);


--
-- Name: staff_services_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.staff_services_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: staff_services_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.staff_services_id_seq OWNED BY public.staff_services.id;


--
-- Name: subscription_cancellations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.subscription_cancellations (
    id integer NOT NULL,
    organization_id integer NOT NULL,
    stripe_subscription_id character varying(255),
    reason character varying(50),
    comment text,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);


--
-- Name: subscription_cancellations_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.subscription_cancellations_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: subscription_cancellations_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.subscription_cancellations_id_seq OWNED BY public.subscription_cancellations.id;


--
-- Name: webhook_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.webhook_events (
    id integer NOT NULL,
    stripe_event_id character varying(255) NOT NULL,
    type character varying(100),
    received_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    raw jsonb NOT NULL
);


--
-- Name: webhook_events_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.webhook_events_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: webhook_events_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.webhook_events_id_seq OWNED BY public.webhook_events.id;


--
-- Name: whatsapp_integrations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.whatsapp_integrations (
    id integer NOT NULL,
    organization_id integer NOT NULL,
    phone_number character varying(50),
    integration_type character varying(50) NOT NULL,
    is_active boolean DEFAULT false NOT NULL,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP
);


--
-- Name: whatsapp_integrations_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.whatsapp_integrations_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: whatsapp_integrations_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.whatsapp_integrations_id_seq OWNED BY public.whatsapp_integrations.id;


--
-- Name: audit_logs id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.audit_logs ALTER COLUMN id SET DEFAULT nextval('public.audit_logs_id_seq'::regclass);


--
-- Name: billing_subscriptions id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.billing_subscriptions ALTER COLUMN id SET DEFAULT nextval('public.billing_subscriptions_id_seq'::regclass);


--
-- Name: bookings id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bookings ALTER COLUMN id SET DEFAULT nextval('public.bookings_id_seq'::regclass);


--
-- Name: cancellations id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.cancellations ALTER COLUMN id SET DEFAULT nextval('public.cancellations_id_seq'::regclass);


--
-- Name: catalog_items id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.catalog_items ALTER COLUMN id SET DEFAULT nextval('public.catalog_items_id_seq'::regclass);


--
-- Name: customers id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.customers ALTER COLUMN id SET DEFAULT nextval('public.customers_id_seq'::regclass);


--
-- Name: faq_answers id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.faq_answers ALTER COLUMN id SET DEFAULT nextval('public.faq_answers_id_seq'::regclass);


--
-- Name: faq_templates id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.faq_templates ALTER COLUMN id SET DEFAULT nextval('public.faq_templates_id_seq'::regclass);


--
-- Name: holidays id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.holidays ALTER COLUMN id SET DEFAULT nextval('public.holidays_id_seq'::regclass);


--
-- Name: idempotency_records id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.idempotency_records ALTER COLUMN id SET DEFAULT nextval('public.idempotency_records_id_seq'::regclass);


--
-- Name: knowledge_chunks id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.knowledge_chunks ALTER COLUMN id SET DEFAULT nextval('public.knowledge_chunks_id_seq'::regclass);


--
-- Name: knowledge_documents id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.knowledge_documents ALTER COLUMN id SET DEFAULT nextval('public.knowledge_documents_id_seq'::regclass);


--
-- Name: organization_members id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.organization_members ALTER COLUMN id SET DEFAULT nextval('public.organization_members_id_seq'::regclass);


--
-- Name: organizations id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.organizations ALTER COLUMN id SET DEFAULT nextval('public.organizations_id_seq'::regclass);


--
-- Name: payments id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payments ALTER COLUMN id SET DEFAULT nextval('public.payments_id_seq'::regclass);


--
-- Name: service_refund_operations id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.service_refund_operations ALTER COLUMN id SET DEFAULT nextval('public.service_refund_operations_id_seq'::regclass);


--
-- Name: staff id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.staff ALTER COLUMN id SET DEFAULT nextval('public.staff_id_seq'::regclass);


--
-- Name: staff_leave id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.staff_leave ALTER COLUMN id SET DEFAULT nextval('public.staff_leave_id_seq'::regclass);


--
-- Name: staff_services id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.staff_services ALTER COLUMN id SET DEFAULT nextval('public.staff_services_id_seq'::regclass);


--
-- Name: subscription_cancellations id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.subscription_cancellations ALTER COLUMN id SET DEFAULT nextval('public.subscription_cancellations_id_seq'::regclass);


--
-- Name: webhook_events id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.webhook_events ALTER COLUMN id SET DEFAULT nextval('public.webhook_events_id_seq'::regclass);


--
-- Name: whatsapp_integrations id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.whatsapp_integrations ALTER COLUMN id SET DEFAULT nextval('public.whatsapp_integrations_id_seq'::regclass);


--
-- Name: audit_logs audit_logs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.audit_logs
    ADD CONSTRAINT audit_logs_pkey PRIMARY KEY (id);


--
-- Name: availability_settings availability_settings_organization_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.availability_settings
    ADD CONSTRAINT availability_settings_organization_id_key UNIQUE (organization_id);


--
-- Name: availability_settings availability_settings_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.availability_settings
    ADD CONSTRAINT availability_settings_pkey PRIMARY KEY (id);


--
-- Name: billing_subscriptions billing_subscriptions_organization_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.billing_subscriptions
    ADD CONSTRAINT billing_subscriptions_organization_id_key UNIQUE (organization_id);


--
-- Name: bookings bookings_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bookings
    ADD CONSTRAINT bookings_pkey PRIMARY KEY (id);


--
-- Name: bookings bookings_room_time_excl; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bookings
    ADD CONSTRAINT bookings_room_time_excl EXCLUDE USING gist (room_id WITH =, tstzrange(starts_at, ends_at, '[)'::text) WITH &&) WHERE ((((booking_type)::text = 'room'::text) AND (room_id IS NOT NULL)));


--
-- Name: bookings bookings_staff_time_excl; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bookings
    ADD CONSTRAINT bookings_staff_time_excl EXCLUDE USING gist (staff_id WITH =, tstzrange(starts_at, ends_at, '[)'::text) WITH &&) WHERE ((((booking_type)::text = 'service'::text) AND (staff_id IS NOT NULL) AND ((status)::text <> ALL ((ARRAY['cancelled'::character varying, 'expired'::character varying])::text[]))));


--
-- Name: cancellations cancellations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.cancellations
    ADD CONSTRAINT cancellations_pkey PRIMARY KEY (id);


--
-- Name: catalog_items catalog_items_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.catalog_items
    ADD CONSTRAINT catalog_items_pkey PRIMARY KEY (id);


--
-- Name: customers customers_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.customers
    ADD CONSTRAINT customers_pkey PRIMARY KEY (id);


--
-- Name: faq_answers faq_answers_organization_id_faq_template_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.faq_answers
    ADD CONSTRAINT faq_answers_organization_id_faq_template_id_key UNIQUE (organization_id, faq_template_id);


--
-- Name: faq_answers faq_answers_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.faq_answers
    ADD CONSTRAINT faq_answers_pkey PRIMARY KEY (id);


--
-- Name: faq_templates faq_templates_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.faq_templates
    ADD CONSTRAINT faq_templates_pkey PRIMARY KEY (id);


--
-- Name: holidays holidays_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.holidays
    ADD CONSTRAINT holidays_pkey PRIMARY KEY (id);


--
-- Name: idempotency_records idempotency_records_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.idempotency_records
    ADD CONSTRAINT idempotency_records_pkey PRIMARY KEY (id);


--
-- Name: idempotency_records idempotency_records_scope_unique; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.idempotency_records
    ADD CONSTRAINT idempotency_records_scope_unique UNIQUE (organization_id, operation, idempotency_key);


--
-- Name: knowledge_chunks knowledge_chunks_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.knowledge_chunks
    ADD CONSTRAINT knowledge_chunks_pkey PRIMARY KEY (id);


--
-- Name: knowledge_documents knowledge_documents_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.knowledge_documents
    ADD CONSTRAINT knowledge_documents_pkey PRIMARY KEY (id);


--
-- Name: normalization_config normalization_config_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.normalization_config
    ADD CONSTRAINT normalization_config_pkey PRIMARY KEY (id);


--
-- Name: organization_members organization_members_organization_id_clerk_user_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.organization_members
    ADD CONSTRAINT organization_members_organization_id_clerk_user_id_key UNIQUE (organization_id, clerk_user_id);


--
-- Name: organization_members organization_members_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.organization_members
    ADD CONSTRAINT organization_members_pkey PRIMARY KEY (id);


--
-- Name: organizations organizations_clerk_org_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.organizations
    ADD CONSTRAINT organizations_clerk_org_id_key UNIQUE (clerk_org_id);


--
-- Name: organizations organizations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.organizations
    ADD CONSTRAINT organizations_pkey PRIMARY KEY (id);


--
-- Name: organizations organizations_user_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.organizations
    ADD CONSTRAINT organizations_user_id_key UNIQUE (user_id);


--
-- Name: payment_options_settings payment_options_settings_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payment_options_settings
    ADD CONSTRAINT payment_options_settings_pkey PRIMARY KEY (id);


--
-- Name: billing_subscriptions payment_settings_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.billing_subscriptions
    ADD CONSTRAINT payment_settings_pkey PRIMARY KEY (id);


--
-- Name: payments payments_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payments
    ADD CONSTRAINT payments_pkey PRIMARY KEY (id);


--
-- Name: service_refund_operations service_refund_operations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.service_refund_operations
    ADD CONSTRAINT service_refund_operations_pkey PRIMARY KEY (id);


--
-- Name: service_refund_operations service_refund_operations_provider_key_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.service_refund_operations
    ADD CONSTRAINT service_refund_operations_provider_key_key UNIQUE (provider_key);


--
-- Name: service_refund_operations service_refund_operations_provider_ref_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.service_refund_operations
    ADD CONSTRAINT service_refund_operations_provider_ref_key UNIQUE (provider_ref);


--
-- Name: service_refund_operations service_refund_operations_receipt_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.service_refund_operations
    ADD CONSTRAINT service_refund_operations_receipt_id_key UNIQUE (receipt_id);


--
-- Name: staff_leave staff_leave_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.staff_leave
    ADD CONSTRAINT staff_leave_pkey PRIMARY KEY (id);


--
-- Name: staff staff_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.staff
    ADD CONSTRAINT staff_pkey PRIMARY KEY (id);


--
-- Name: staff_services staff_services_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.staff_services
    ADD CONSTRAINT staff_services_pkey PRIMARY KEY (id);


--
-- Name: staff_services staff_services_staff_id_service_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.staff_services
    ADD CONSTRAINT staff_services_staff_id_service_id_key UNIQUE (staff_id, service_id);


--
-- Name: subscription_cancellations subscription_cancellations_organization_id_stripe_subscript_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.subscription_cancellations
    ADD CONSTRAINT subscription_cancellations_organization_id_stripe_subscript_key UNIQUE (organization_id, stripe_subscription_id);


--
-- Name: subscription_cancellations subscription_cancellations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.subscription_cancellations
    ADD CONSTRAINT subscription_cancellations_pkey PRIMARY KEY (id);


--
-- Name: webhook_events webhook_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.webhook_events
    ADD CONSTRAINT webhook_events_pkey PRIMARY KEY (id);


--
-- Name: webhook_events webhook_events_stripe_event_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.webhook_events
    ADD CONSTRAINT webhook_events_stripe_event_id_key UNIQUE (stripe_event_id);


--
-- Name: whatsapp_integrations whatsapp_integrations_organization_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.whatsapp_integrations
    ADD CONSTRAINT whatsapp_integrations_organization_id_key UNIQUE (organization_id);


--
-- Name: whatsapp_integrations whatsapp_integrations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.whatsapp_integrations
    ADD CONSTRAINT whatsapp_integrations_pkey PRIMARY KEY (id);


--
-- Name: audit_logs_created_at_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX audit_logs_created_at_idx ON public.audit_logs USING btree (created_at);


--
-- Name: audit_logs_entity_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX audit_logs_entity_idx ON public.audit_logs USING btree (entity_type, entity_id);


--
-- Name: audit_logs_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX audit_logs_organization_idx ON public.audit_logs USING btree (organization_id);


--
-- Name: availability_settings_organization_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX availability_settings_organization_id_idx ON public.availability_settings USING btree (organization_id);


--
-- Name: bookings_booking_code_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX bookings_booking_code_idx ON public.bookings USING btree (booking_code);


--
-- Name: bookings_booking_type_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX bookings_booking_type_idx ON public.bookings USING btree (booking_type);


--
-- Name: bookings_created_by_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX bookings_created_by_idx ON public.bookings USING btree (created_by);


--
-- Name: bookings_org_code_unique_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX bookings_org_code_unique_idx ON public.bookings USING btree (organization_id, booking_code);


--
-- Name: bookings_organization_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX bookings_organization_id_idx ON public.bookings USING btree (organization_id);


--
-- Name: bookings_status_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX bookings_status_idx ON public.bookings USING btree (status);


--
-- Name: bookings_time_range_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX bookings_time_range_idx ON public.bookings USING gist (tstzrange(starts_at, ends_at, '[)'::text));


--
-- Name: bookings_time_window_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX bookings_time_window_idx ON public.bookings USING btree (starts_at, ends_at);


--
-- Name: bookings_updated_by_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX bookings_updated_by_idx ON public.bookings USING btree (updated_by);


--
-- Name: cancellations_booking_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX cancellations_booking_idx ON public.cancellations USING btree (booking_type, booking_id);


--
-- Name: cancellations_created_by_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX cancellations_created_by_idx ON public.cancellations USING btree (created_by);


--
-- Name: cancellations_date_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX cancellations_date_idx ON public.cancellations USING btree (cancelled_at);


--
-- Name: cancellations_organization_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX cancellations_organization_id_idx ON public.cancellations USING btree (organization_id);


--
-- Name: cancellations_refund_status_processed_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX cancellations_refund_status_processed_idx ON public.cancellations USING btree (refund_status, processed_at);


--
-- Name: cancellations_updated_by_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX cancellations_updated_by_idx ON public.cancellations USING btree (updated_by);


--
-- Name: catalog_items_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX catalog_items_organization_idx ON public.catalog_items USING btree (organization_id);


--
-- Name: catalog_items_organization_type_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX catalog_items_organization_type_idx ON public.catalog_items USING btree (organization_id, type);


--
-- Name: customers_org_email_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX customers_org_email_unique ON public.customers USING btree (organization_id, email);


--
-- Name: customers_org_email_unique_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX customers_org_email_unique_idx ON public.customers USING btree (organization_id, lower((email)::text)) WHERE (email IS NOT NULL);


--
-- Name: customers_org_phone_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX customers_org_phone_unique ON public.customers USING btree (organization_id, phone);


--
-- Name: customers_org_phone_unique_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX customers_org_phone_unique_idx ON public.customers USING btree (organization_id, phone) WHERE (phone IS NOT NULL);


--
-- Name: customers_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX customers_organization_idx ON public.customers USING btree (organization_id);


--
-- Name: faq_answers_embedding_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX faq_answers_embedding_idx ON public.faq_answers USING hnsw (embedding public.vector_cosine_ops) WITH (m='16', ef_construction='64');


--
-- Name: faq_answers_org_embedding_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX faq_answers_org_embedding_idx ON public.faq_answers USING btree (organization_id) WHERE (embedding IS NOT NULL);


--
-- Name: faq_answers_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX faq_answers_organization_idx ON public.faq_answers USING btree (organization_id);


--
-- Name: faq_templates_business_category_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX faq_templates_business_category_idx ON public.faq_templates USING btree (business_category);


--
-- Name: faq_templates_scope_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX faq_templates_scope_idx ON public.faq_templates USING btree (scope);


--
-- Name: holidays_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX holidays_organization_idx ON public.holidays USING btree (organization_id);


--
-- Name: idempotency_records_org_op_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idempotency_records_org_op_idx ON public.idempotency_records USING btree (organization_id, operation);


--
-- Name: idx_catalog_items_org_canonical; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_catalog_items_org_canonical ON public.catalog_items USING btree (organization_id, canonical_key) WHERE (canonical_key IS NOT NULL);


--
-- Name: idx_normalization_config_config_json; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_normalization_config_config_json ON public.normalization_config USING gin (config_json);


--
-- Name: idx_normalization_config_scope; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_normalization_config_scope ON public.normalization_config USING btree (scope);


--
-- Name: idx_normalization_config_version; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_normalization_config_version ON public.normalization_config USING btree (version);


--
-- Name: idx_org_members_org_user_composite; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_org_members_org_user_composite ON public.organization_members USING btree (organization_id, clerk_user_id);


--
-- Name: idx_organizations_business_category_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_organizations_business_category_id ON public.organizations USING btree (business_category_id) WHERE (business_category_id IS NOT NULL);


--
-- Name: idx_organizations_clerk_org_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_organizations_clerk_org_id ON public.organizations USING btree (clerk_org_id) WHERE (clerk_org_id IS NOT NULL);


--
-- Name: idx_organizations_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_organizations_user_id ON public.organizations USING btree (user_id) WHERE (user_id IS NOT NULL);


--
-- Name: knowledge_chunks_embedding_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX knowledge_chunks_embedding_idx ON public.knowledge_chunks USING hnsw (embedding public.vector_cosine_ops) WITH (m='16', ef_construction='64');


--
-- Name: knowledge_chunks_org_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX knowledge_chunks_org_idx ON public.knowledge_chunks USING btree (org_id);


--
-- Name: knowledge_chunks_source_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX knowledge_chunks_source_idx ON public.knowledge_chunks USING btree (org_id, source_type, source_id);


--
-- Name: knowledge_documents_org_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX knowledge_documents_org_idx ON public.knowledge_documents USING btree (org_id);


--
-- Name: knowledge_documents_org_status_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX knowledge_documents_org_status_idx ON public.knowledge_documents USING btree (org_id, status);


--
-- Name: org_members_org_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX org_members_org_idx ON public.organization_members USING btree (organization_id);


--
-- Name: org_members_user_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX org_members_user_idx ON public.organization_members USING btree (clerk_user_id);


--
-- Name: payment_options_settings_organization_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX payment_options_settings_organization_id_idx ON public.payment_options_settings USING btree (organization_id);


--
-- Name: payment_options_settings_organization_id_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX payment_options_settings_organization_id_unique ON public.payment_options_settings USING btree (organization_id);


--
-- Name: payments_booking_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX payments_booking_idx ON public.payments USING btree (booking_type, booking_id);


--
-- Name: payments_created_by_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX payments_created_by_idx ON public.payments USING btree (created_by);


--
-- Name: payments_date_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX payments_date_idx ON public.payments USING btree (payment_date);


--
-- Name: payments_organization_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX payments_organization_id_idx ON public.payments USING btree (organization_id);


--
-- Name: payments_unique_stripe_intent; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX payments_unique_stripe_intent ON public.payments USING btree (organization_id, booking_type, booking_id, stripe_payment_intent_id);


--
-- Name: payments_updated_by_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX payments_updated_by_idx ON public.payments USING btree (updated_by);


--
-- Name: service_refund_operations_booking_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX service_refund_operations_booking_idx ON public.service_refund_operations USING btree (organization_id, booking_id);


--
-- Name: staff_leave_staff_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX staff_leave_staff_idx ON public.staff_leave USING btree (staff_id);


--
-- Name: staff_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX staff_organization_idx ON public.staff USING btree (organization_id);


--
-- Name: staff_services_service_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX staff_services_service_idx ON public.staff_services USING btree (service_id);


--
-- Name: staff_services_staff_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX staff_services_staff_idx ON public.staff_services USING btree (staff_id);


--
-- Name: staff_services_staff_service_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX staff_services_staff_service_idx ON public.staff_services USING btree (staff_id, service_id);


--
-- Name: subscription_cancellations_org_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX subscription_cancellations_org_idx ON public.subscription_cancellations USING btree (organization_id);


--
-- Name: availability_settings update_availability_settings_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_availability_settings_updated_at BEFORE UPDATE ON public.availability_settings FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: billing_subscriptions update_billing_subscriptions_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_billing_subscriptions_updated_at BEFORE UPDATE ON public.billing_subscriptions FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: cancellations update_cancellations_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_cancellations_updated_at BEFORE UPDATE ON public.cancellations FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: catalog_items update_catalog_items_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_catalog_items_updated_at BEFORE UPDATE ON public.catalog_items FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: customers update_customers_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_customers_updated_at BEFORE UPDATE ON public.customers FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: faq_answers update_faq_answers_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_faq_answers_updated_at BEFORE UPDATE ON public.faq_answers FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: faq_templates update_faq_templates_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_faq_templates_updated_at BEFORE UPDATE ON public.faq_templates FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: holidays update_holidays_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_holidays_updated_at BEFORE UPDATE ON public.holidays FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: knowledge_documents update_knowledge_documents_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_knowledge_documents_updated_at BEFORE UPDATE ON public.knowledge_documents FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: normalization_config update_normalization_config_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_normalization_config_updated_at BEFORE UPDATE ON public.normalization_config FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: organization_members update_organization_members_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_organization_members_updated_at BEFORE UPDATE ON public.organization_members FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: organizations update_organizations_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_organizations_updated_at BEFORE UPDATE ON public.organizations FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: payments update_payments_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_payments_updated_at BEFORE UPDATE ON public.payments FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: staff_leave update_staff_leave_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_staff_leave_updated_at BEFORE UPDATE ON public.staff_leave FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: staff update_staff_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_staff_updated_at BEFORE UPDATE ON public.staff FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: whatsapp_integrations update_whatsapp_integrations_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_whatsapp_integrations_updated_at BEFORE UPDATE ON public.whatsapp_integrations FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: audit_logs audit_logs_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.audit_logs
    ADD CONSTRAINT audit_logs_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;


--
-- Name: availability_settings availability_settings_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.availability_settings
    ADD CONSTRAINT availability_settings_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;


--
-- Name: bookings bookings_catalog_item_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bookings
    ADD CONSTRAINT bookings_catalog_item_id_fkey FOREIGN KEY (catalog_item_id) REFERENCES public.catalog_items(id) ON DELETE CASCADE;


--
-- Name: bookings bookings_customer_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bookings
    ADD CONSTRAINT bookings_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE CASCADE;


--
-- Name: bookings bookings_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bookings
    ADD CONSTRAINT bookings_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;


--
-- Name: bookings bookings_staff_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bookings
    ADD CONSTRAINT bookings_staff_id_fkey FOREIGN KEY (staff_id) REFERENCES public.staff(id) ON DELETE SET NULL;


--
-- Name: cancellations cancellations_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.cancellations
    ADD CONSTRAINT cancellations_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;


--
-- Name: catalog_items catalog_items_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.catalog_items
    ADD CONSTRAINT catalog_items_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;


--
-- Name: customers customers_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.customers
    ADD CONSTRAINT customers_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;


--
-- Name: faq_answers faq_answers_faq_template_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.faq_answers
    ADD CONSTRAINT faq_answers_faq_template_id_fkey FOREIGN KEY (faq_template_id) REFERENCES public.faq_templates(id) ON DELETE SET NULL;


--
-- Name: faq_answers faq_answers_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.faq_answers
    ADD CONSTRAINT faq_answers_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;


--
-- Name: holidays holidays_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.holidays
    ADD CONSTRAINT holidays_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;


--
-- Name: idempotency_records idempotency_records_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.idempotency_records
    ADD CONSTRAINT idempotency_records_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;


--
-- Name: knowledge_chunks knowledge_chunks_org_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.knowledge_chunks
    ADD CONSTRAINT knowledge_chunks_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.organizations(id) ON DELETE CASCADE;


--
-- Name: knowledge_documents knowledge_documents_org_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.knowledge_documents
    ADD CONSTRAINT knowledge_documents_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.organizations(id) ON DELETE CASCADE;


--
-- Name: organization_members organization_members_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.organization_members
    ADD CONSTRAINT organization_members_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;


--
-- Name: payment_options_settings payment_options_settings_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payment_options_settings
    ADD CONSTRAINT payment_options_settings_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;


--
-- Name: billing_subscriptions payment_settings_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.billing_subscriptions
    ADD CONSTRAINT payment_settings_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;


--
-- Name: payments payments_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payments
    ADD CONSTRAINT payments_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;


--
-- Name: service_refund_operations service_refund_operations_booking_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.service_refund_operations
    ADD CONSTRAINT service_refund_operations_booking_id_fkey FOREIGN KEY (booking_id) REFERENCES public.bookings(id) ON DELETE CASCADE;


--
-- Name: service_refund_operations service_refund_operations_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.service_refund_operations
    ADD CONSTRAINT service_refund_operations_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;


--
-- Name: service_refund_operations service_refund_operations_receipt_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.service_refund_operations
    ADD CONSTRAINT service_refund_operations_receipt_id_fkey FOREIGN KEY (receipt_id) REFERENCES public.idempotency_records(id) ON DELETE CASCADE;


--
-- Name: staff_leave staff_leave_staff_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.staff_leave
    ADD CONSTRAINT staff_leave_staff_id_fkey FOREIGN KEY (staff_id) REFERENCES public.staff(id) ON DELETE CASCADE;


--
-- Name: staff staff_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.staff
    ADD CONSTRAINT staff_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;


--
-- Name: staff_services staff_services_service_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.staff_services
    ADD CONSTRAINT staff_services_service_id_fkey FOREIGN KEY (service_id) REFERENCES public.catalog_items(id) ON DELETE CASCADE;


--
-- Name: staff_services staff_services_staff_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.staff_services
    ADD CONSTRAINT staff_services_staff_id_fkey FOREIGN KEY (staff_id) REFERENCES public.staff(id) ON DELETE CASCADE;


--
-- Name: subscription_cancellations subscription_cancellations_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.subscription_cancellations
    ADD CONSTRAINT subscription_cancellations_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;


--
-- Name: whatsapp_integrations whatsapp_integrations_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.whatsapp_integrations
    ADD CONSTRAINT whatsapp_integrations_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;


--
-- PostgreSQL database dump complete
--


