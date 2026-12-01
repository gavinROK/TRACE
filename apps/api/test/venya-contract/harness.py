"""Throwaway venya core for protocol verification. NEVER point this at a real deployment.

Boots venya's real FastAPI server (its own code, unmodified) against a
disposable local PostgreSQL database, and offers fixture commands that use
venya's own managers to create a user, a session, executors and secrets.
Creating a session this way skips the hardware-key login — acceptable only
because the database is a throwaway on loopback; it proves how venya's API
behaves, not that a person authenticated.
"""
import json, os, sys, tempfile, pathlib
from datetime import UTC, datetime, timedelta

def _sqlalchemy_url(url: str) -> str:
    return url.replace("postgresql://", "postgresql+psycopg2://", 1) if url.startswith("postgresql://") else url


DB_URL = _sqlalchemy_url(os.environ.get("HARNESS_DB_URL", ""))
DB_NAME = DB_URL.rsplit("/", 1)[-1].split("?")[0]
STATE = pathlib.Path(os.environ.get("HARNESS_STATE", str(pathlib.Path(__file__).parent / ".state")))
STATE.mkdir(parents=True, exist_ok=True)
PASSPHRASE = "contract-harness-passphrase-not-a-secret"

def env():
    for name in ("mtls.crt", "mtls.key"):
        (STATE / name).touch()
    os.environ.update({
        "VENYA_ENV_DIR": str(STATE),
        "VENYA_DB_URL": DB_URL,
        "VENYA_DB__DATABASE_URL": DB_URL,
        "VENYA_DB__PASSPHRASE": PASSPHRASE,
        "VENYA_RECOVERY_CODE_PEPPER": "contract-harness-pepper",
        "VENYA_MTLS_CERT": str(STATE / "mtls.crt"),
        "VENYA_MTLS_KEY": str(STATE / "mtls.key"),
        "VENYA_CA_DIR": str(STATE / "ca"),
        "VENYA_CA_KEY_PASSPHRASE": "contract-harness-ca",
        "VENYA_HOST": "127.0.0.1",
        "VENYA_PORT": os.environ.get("HARNESS_PORT", "18080"),
        "VENYA_SESSION__ACCESS_TOKEN_TTL": os.environ.get("HARNESS_ACCESS_TTL", "300"),
        "VENYA_SESSION__SESSION_TIMEOUT": os.environ.get("HARNESS_IDLE", "900"),
        "VENYA_SESSION__MAX_SESSION_DURATION": os.environ.get("HARNESS_HARD_CAP", "14400"),
    })

def backend():
    from core.engine.backend import Backend, BackendConfig
    return Backend(BackendConfig(database_url=DB_URL, passphrase=PASSPHRASE.encode()))

def cmd_migrate():
    """venya's own Alembic migrations, from the checkout named by VENYA_SRC."""
    from alembic import command
    from alembic.config import Config

    ini = pathlib.Path(os.environ["VENYA_SRC"]) / "packages" / "core" / "alembic.ini"
    cfg = Config(str(ini))
    script = cfg.get_main_option("script_location")
    if script and not pathlib.Path(script).is_absolute():
        cfg.set_main_option("script_location", str(ini.parent / script))
    command.upgrade(cfg, "head")


def cmd_create_databases():
    """(Re)creates the throwaway databases named on the command line. Each name must end in _test."""
    import psycopg2

    names = sys.argv[2:]
    if not names or any(not n.endswith("_test") or not n.replace("_", "").isalnum() for n in names):
        raise SystemExit("refusing: database names must be simple names ending in _test")
    conn = psycopg2.connect(os.environ["HARNESS_ADMIN_URL"])
    conn.autocommit = True
    with conn.cursor() as cur:
        for name in names:
            cur.execute(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)')
            cur.execute(f'CREATE DATABASE "{name}"')
    conn.close()
    print(json.dumps({"created": names}))

def cmd_serve():
    import uvicorn
    from server.app import create_app
    from server.config import ServerConfig
    cfg = ServerConfig()
    print("session config:", cfg.session.model_dump(), flush=True)
    uvicorn.run(create_app(cfg), host=cfg.host, port=cfg.port, log_level="warning")

def cmd_fixture(args):
    from core.iam.models import Executor, Role, RoleMember, Session as SessionRow, User
    from core.iam.session_manager import SessionConfig, SessionManager
    db = backend().get_session()
    try:
        action = args[0]
        if action == "user":
            user_id, perm = args[1], args[2]
            if not db.query(User).filter(User.user_id == user_id).first():
                db.add(User(user_id=user_id, display_name=user_id, status="active", enrolled_at=datetime.now(UTC)))
                db.flush()
            role = db.query(Role).filter(Role.name == f"contract-{perm}").first()
            if not role:
                role = Role(name=f"contract-{perm}", permissions=perm); db.add(role); db.flush()
            if not db.query(RoleMember).filter(RoleMember.user_id == user_id, RoleMember.role_id == role.id).first():
                db.add(RoleMember(user_id=user_id, role_id=role.id))
            db.commit(); print(json.dumps({"user": user_id, "role": role.name}))
        elif action == "session":
            cfg = SessionConfig(
                session_timeout=timedelta(seconds=int(os.environ.get("HARNESS_IDLE", "900"))),
                access_token_ttl=timedelta(seconds=int(os.environ.get("HARNESS_ACCESS_TTL", "300"))),
                max_session_duration=timedelta(seconds=int(os.environ.get("HARNESS_HARD_CAP", "14400"))),
            )
            row, token = SessionManager(db, cfg).create_session(args[1])
            db.commit(); print(json.dumps({"session_id": row.id, "access_token": token.token}))
        elif action == "list-sessions":
            print(json.dumps({"sessions": [row.id for row in db.query(SessionRow).all()]}))
        elif action == "revoke-session":
            n = db.query(SessionRow).filter(SessionRow.id == int(args[1])).delete(); db.commit(); print(json.dumps({"deleted": n}))
        elif action == "age-session":   # make a session look older than the hard cap
            row = db.query(SessionRow).filter(SessionRow.id == int(args[1])).first()
            row.created_at = datetime.now(UTC) - timedelta(seconds=int(args[2])); db.commit(); print(json.dumps({"aged": row.id}))
        elif action == "idle-session":  # idle-expire a session (expires_at in the past)
            row = db.query(SessionRow).filter(SessionRow.id == int(args[1])).first()
            row.expires_at = datetime.now(UTC) - timedelta(hours=1); db.commit(); print(json.dumps({"idled": row.id}))
        elif action == "executor":
            ex_id, state = args[1], args[2]
            row = db.query(Executor).filter(Executor.id == ex_id).first() or Executor(id=ex_id, hostname=ex_id)
            now = datetime.now(UTC)
            row.enrolled_at = now - timedelta(days=1)
            row.status = "revoked" if state == "revoked" else ("pending" if state == "pending" else "active")
            row.revoked_at = now if state == "revoked" else None
            row.last_heartbeat = now if state == "online" else (now - timedelta(hours=3) if state in ("offline", "revoked") else None)
            row.version = "0.1.0a12"
            db.add(row); db.commit(); print(json.dumps({"executor": ex_id, "state": state}))
        elif action == "reset":
            for table in ("execution_session_secrets", "execution_sessions", "sessions", "secret_roles", "secrets", "role_members", "roles", "executors", "users", "audit_events"):
                db.execute(__import__("sqlalchemy").text(f"DELETE FROM {table}"))
            db.commit(); print(json.dumps({"reset": True}))
        else:
            raise SystemExit(f"unknown fixture {action}")
    finally:
        db.close()

if __name__ == "__main__":
    if sys.argv[1] == "create-databases":
        cmd_create_databases()
        raise SystemExit(0)
    if not DB_NAME.endswith("_test"):
        raise SystemExit("refusing: HARNESS_DB_URL must name a throwaway database ending in _test")
    env()
    {"migrate": cmd_migrate, "serve": cmd_serve}.get(sys.argv[1], lambda: cmd_fixture(sys.argv[2:]))()
