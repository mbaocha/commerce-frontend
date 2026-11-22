import json
import os
import sys
from datetime import datetime, timedelta, timezone

import requests


def iso_in_hours(hours_from_now: float) -> str:
    return (datetime.now(timezone.utc) + timedelta(hours=hours_from_now)).isoformat()


def iso_in_days(days_from_now: float) -> str:
    return (datetime.now(timezone.utc) + timedelta(days=days_from_now)).isoformat()


def iso_date(days_from_now: float) -> str:
    return (datetime.now(timezone.utc) + timedelta(days=days_from_now)).date().isoformat()


def post_booking(url: str, payload: dict) -> requests.Response:
    print(f"\nPOST {url}")
    print("Payload:")
    print(json.dumps(payload, indent=2))
    try:
        resp = requests.post(url, json=payload, timeout=15)
    except Exception as exc:
        print(f"Request failed: {exc}")
        sys.exit(1)

    print(f"Status: {resp.status_code}")
    try:
        body = resp.json()
    except Exception:
        print("Non-JSON response:")
        print(resp.text)
        sys.exit(1)

    print("Response JSON:")
    print(json.dumps(body, indent=2))
    return resp


def get_availability_services(base_url: str, org_id: int, service_id: int, date: str) -> requests.Response:
    url = f"{base_url}/api/internal/availability/services"
    params = {
        "organization_id": org_id,
        "service_id": service_id,
        "date": date,
    }
    print(f"\nGET {url}")
    print("Params:")
    print(json.dumps(params, indent=2))
    resp = requests.get(url, params=params, timeout=15)
    print(f"Status: {resp.status_code}")
    try:
        body = resp.json()
        print("Response JSON:")
        print(json.dumps(body, indent=2))
    except Exception:
        print("Non-JSON response:")
        print(resp.text)
    return resp


def get_availability_reservation(base_url: str, org_id: int, check_in: str, check_out: str, guests: int) -> requests.Response:
    url = f"{base_url}/api/internal/availability/reservation"
    params = {
        "organization_id": org_id,
        "check_in": check_in,
        "check_out": check_out,
        "guests": guests,
    }
    print(f"\nGET {url}")
    print("Params:")
    print(json.dumps(params, indent=2))
    resp = requests.get(url, params=params, timeout=15)
    print(f"Status: {resp.status_code}")
    try:
        body = resp.json()
        print("Response JSON:")
        print(json.dumps(body, indent=2))
    except Exception:
        print("Non-JSON response:")
        print(resp.text)
    return resp


def search_bookings(base_url: str, org_id: int, query: dict) -> requests.Response:
    url = f"{base_url}/api/internal/organizations/{org_id}/bookings/search"
    print(f"\nGET {url}")
    print("Params:")
    print(json.dumps(query, indent=2))
    resp = requests.get(url, params=query, timeout=15)
    print(f"Status: {resp.status_code}")
    try:
        body = resp.json()
        print("Response JSON:")
        print(json.dumps(body, indent=2))
    except Exception:
        print("Non-JSON response:")
        print(resp.text)
    return resp


def load_env_from_file(path: str = ".env.local") -> dict:
    """Lightweight .env loader to access DB credentials at runtime."""
    env = {}
    try:
        with open(path, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                env[k.strip()] = v.strip()
    except FileNotFoundError:
        print(f"⚠️ Env file not found at {path}; relying on existing environment variables.")
    except Exception as exc:
        print(f"⚠️ Failed to read {path}: {exc}")
    return env


def run_sql(sql_text: str, env: dict):
    """Execute SQL using psycopg2 with DATABASE_URL from env or .env.local."""
    database_url = os.environ.get("DATABASE_URL") or env.get("DATABASE_URL")
    if not database_url:
        raise RuntimeError("DATABASE_URL not found in environment or .env.local")

    print(f"\nExecuting SQL:\n{sql_text.strip()}\n")
    try:
        import psycopg2  # noqa: WPS433
    except ImportError as exc:
        raise RuntimeError("psycopg2 is required to run SQL. Install with `pip install psycopg2-binary`.") from exc

    with psycopg2.connect(database_url) as conn:
        with conn.cursor() as cur:
            cur.execute(sql_text)
        conn.commit()
    print("✅ SQL executed successfully.")


def cancel_booking(base_url: str, booking_code: str, org_id: int) -> requests.Response:
    url = f"{base_url}/api/internal/bookings/{booking_code}/cancel"
    print(f"\nPOST {url}")
    try:
        resp = requests.post(url, params={"organization_id": org_id}, timeout=15)
    except Exception as exc:
        print(f"Request failed: {exc}")
        sys.exit(1)

    print(f"Status: {resp.status_code}")
    try:
        body = resp.json()
    except Exception:
        print("Non-JSON response:")
        print(resp.text)
        sys.exit(1)

    print("Response JSON:")
    print(json.dumps(body, indent=2))
    return resp


def main():
    base_url = os.environ.get("BASE_URL", "http://127.0.0.1:3000")
    org_id = int(os.environ.get("ORG_ID", "1"))
    customer_id = int(os.environ.get("CUSTOMER_ID", "9103"))
    service_item_id = int(os.environ.get("ITEM_ID", "17"))
    room_item_id = int(os.environ.get("ROOM_ITEM_ID", "6"))
    staff_id_env = os.environ.get("STAFF_ID")
    staff_id = int(staff_id_env) if staff_id_env not in (None, "", "null") else None

    url = f"{base_url}/api/internal/bookings"
    env_from_file = load_env_from_file()

    # 1) Service availability (runs first)
    service_date = iso_date(0)
    resp_service_avail = get_availability_services(base_url, org_id, service_item_id, service_date)
    if resp_service_avail.status_code not in (200, 204):
        print("⚠️ Service availability check did not return 200/204. Proceeding with bookings.")

    # 2) Service booking (exact-time)
    service_payload = {
        "organization_id": org_id,
        "customer_id": customer_id,
        "booking_type": "service",
        "item_id": service_item_id,
        "start_time": iso_in_hours(1),   # 1 hour from now
        "end_time": iso_in_hours(1.5),   # 90 minutes from now
        "addons": [],
    }
    if staff_id is not None:
        service_payload["staff_id"] = staff_id

    resp_service = post_booking(url, service_payload)
    if resp_service.status_code != 201:
        print("Service booking was not created. See response above for details.")
        sys.exit(1)
    print("✅ Service booking created successfully.")
    service_booking_code = resp_service.json().get("booking_code")
    if not service_booking_code:
        print("⚠️ Service booking response missing booking_code. Skipping cancellation test.")
        service_booking_code = None

    # 2b) Booking search (service) - should run before category change
    try:
        resp_search_service = search_bookings(
            base_url,
            org_id,
            {
                "customer_id": customer_id,
                "booking_type": "service",
                "limit": 5,
                "sort_by": "starts_at",
                "sort_order": "desc",
            },
        )
        if resp_search_service.status_code == 200:
            body = resp_search_service.json()
            bookings = body.get("bookings") or []
            codes = {b.get("booking_code") for b in bookings if isinstance(b, dict)}
            if service_booking_code and service_booking_code not in codes:
                print("⚠️ Service booking not found in search results.")
        else:
            print(f"⚠️ Service booking search returned status {resp_search_service.status_code}.")
    except Exception as exc:  # noqa: WPS440
        print(f"⚠️ Service booking search failed: {exc}")

    # Switch org category to hospitality before reservation availability/tests
    try:
        run_sql(
            """
            UPDATE organizations
            SET business_category_id = 'hospitality',
                updated_at = NOW()
            WHERE id = 1;
            """,
            env_from_file,
        )
    except Exception as exc:  # noqa: WPS440
        print(f"⚠️ Could not set business_category_id to hospitality: {exc}")

    # 3) Reservation availability
    check_in = iso_in_days(1)
    check_out = iso_in_days(3)
    resp_res_avail = get_availability_reservation(base_url, org_id, check_in, check_out, guests=1)
    if resp_res_avail.status_code not in (200, 204):
        print("⚠️ Reservation availability check did not return 200/204. Proceeding with bookings.")

    # 4) Reservation booking
    reservation_payload = {
        "organization_id": org_id,
        "customer_id": customer_id,
        "booking_type": "reservation",
        "item_id": room_item_id,
        "check_in": check_in,   # tomorrow
        "check_out": check_out,  # two nights
        "extras": [],
        "guests": 1,
    }

    resp_reservation = post_booking(url, reservation_payload)
    if resp_reservation.status_code not in (201, 409):
        print("Reservation booking was not created. See response above for details.")
        sys.exit(1)
    reservation_booking_code = None
    if resp_reservation.status_code == 201:
        print("✅ Reservation booking created successfully.")
        reservation_booking_code = resp_reservation.json().get("booking_code")
        if not reservation_booking_code:
            print("⚠️ Reservation booking response missing booking_code. Skipping cancellation test.")
        else:
            try:
                resp_search_res = search_bookings(
                    base_url,
                    org_id,
                    {
                        "customer_id": customer_id,
                        "booking_type": "reservation",
                        "limit": 5,
                        "sort_by": "starts_at",
                        "sort_order": "desc",
                    },
                )
                if resp_search_res.status_code == 200:
                    body = resp_search_res.json()
                    bookings = body.get("bookings") or []
                    codes = {b.get("booking_code") for b in bookings if isinstance(b, dict)}
                    if reservation_booking_code not in codes:
                        print("⚠️ Reservation booking not found in search results.")
                else:
                    print(f"⚠️ Reservation booking search returned status {resp_search_res.status_code}.")
            except Exception as exc:  # noqa: WPS440
                print(f"⚠️ Reservation booking search failed: {exc}")
    else:
        print("⚠️ Reservation booking returned 409 (likely no inventory).")

    # 5) Cancel service booking
    if service_booking_code:
        print("\n" + "="*60)
        print("Testing Service Booking Cancellation")
        print("="*60)
        resp_cancel_service = cancel_booking(base_url, service_booking_code, org_id)
        if resp_cancel_service.status_code in (200, 201):
            print("✅ Service booking cancelled successfully.")
        else:
            print(f"⚠️ Service booking cancellation returned status {resp_cancel_service.status_code}.")

    # 6) Cancel reservation booking (if created)
    if reservation_booking_code:
        print("\n" + "="*60)
        print("Testing Reservation Booking Cancellation")
        print("="*60)
        resp_cancel_reservation = cancel_booking(base_url, reservation_booking_code, org_id)
        if resp_cancel_reservation.status_code in (200, 201):
            print("✅ Reservation booking cancelled successfully.")
        else:
            print(f"⚠️ Reservation booking cancellation returned status {resp_cancel_reservation.status_code}.")

    # Revert org category to beauty_and_wellness
    try:
        run_sql(
            """
            UPDATE organizations
            SET business_category_id = 'beauty_and_wellness',
                updated_at = NOW()
            WHERE id = 1;
            """,
            env_from_file,
        )
    except Exception as exc:  # noqa: WPS440
        print(f"⚠️ Could not revert business_category_id to beauty_and_wellness: {exc}")


if __name__ == "__main__":
    main()

