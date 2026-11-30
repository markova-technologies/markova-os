"""
Markova OS — Unified Application Cryptography (P0-SEC-012 / F-12 / ADR-05)
──────────────────────────────────────────────────────────────────────────
- Primary v1 Envelope: `v1:gcm:<iv_b64>:<tag_b64>:<ct_b64>`
  AES-256-GCM with per-tenant HKDF-SHA256(VAULT_MASTER_KEY, salt="markova-vault-v1", info="tenant:<company_id>").
  Byte-for-byte compatible with Node.js `kernel/identity/secret-vault.js`.
- Transparent dual-read support for legacy PBKDF2-AESGCM and Fernet (`gAAAA...`) ciphertexts.
- Fail-closed: NEVER falls back to silent plaintext storage when master keys are unset.
"""

import base64
import os
from datetime import datetime
from typing import Optional

from cryptography.fernet import Fernet
from cryptography.hazmat.backends import default_backend
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC

V1_PREFIX = "v1:gcm:"
V1_SALT = b"markova-vault-v1"

SALT_LENGTH = 16
IV_LENGTH = 16
TAG_LENGTH = 16
ITERATIONS = 100000
KEY_LENGTH = 32


def get_vault_master_key() -> bytes:
    raw = (os.getenv("VAULT_MASTER_KEY") or "").strip()
    if not raw:
        raise RuntimeError(
            "FATAL [P0-SEC-012]: VAULT_MASTER_KEY environment variable is required (64 hex chars)."
        )
    try:
        key_bytes = bytes.fromhex(raw)
    except ValueError as exc:
        raise RuntimeError("FATAL [P0-SEC-012]: VAULT_MASTER_KEY must be valid hexadecimal.") from exc
    if len(key_bytes) < 32:
        raise RuntimeError("FATAL [P0-SEC-012]: VAULT_MASTER_KEY must be at least 32 bytes (64 hex chars).")
    return key_bytes[:32]


def get_master_key() -> str:
    key = (os.getenv("ENCRYPTION_KEY") or os.getenv("VAULT_MASTER_KEY") or "").strip()
    if not key:
        raise RuntimeError(
            "FATAL [P0-SEC-012]: ENCRYPTION_KEY or VAULT_MASTER_KEY environment variable is required."
        )
    return key


def derive_tenant_key_v1(company_id: str, master_key_bytes: Optional[bytes] = None) -> bytes:
    if not company_id:
        raise ValueError("company_id is required for per-tenant HKDF derivation")
    mk = master_key_bytes if master_key_bytes is not None else get_vault_master_key()
    hkdf = HKDF(
        algorithm=hashes.SHA256(),
        length=32,
        salt=V1_SALT,
        info=f"tenant:{company_id}".encode("utf-8"),
        backend=default_backend(),
    )
    return hkdf.derive(mk)


def encrypt_tenant_secret(company_id: str, plaintext: str, master_key_bytes: Optional[bytes] = None) -> str:
    """Encrypt string into `v1:gcm:<iv_b64>:<tag_b64>:<ct_b64>` matching Node `LocalVault.encryptEnvelope`."""
    if plaintext is None:
        return plaintext
    key = derive_tenant_key_v1(str(company_id), master_key_bytes)
    iv = os.urandom(12)
    aesgcm = AESGCM(key)
    ct_and_tag = aesgcm.encrypt(iv, str(plaintext).encode("utf-8"), None)
    ct = ct_and_tag[:-16]
    tag = ct_and_tag[-16:]
    return (
        f"{V1_PREFIX}"
        f"{base64.b64encode(iv).decode('ascii')}:"
        f"{base64.b64encode(tag).decode('ascii')}:"
        f"{base64.b64encode(ct).decode('ascii')}"
    )


def decrypt_tenant_secret(company_id: str, envelope: str, master_key_bytes: Optional[bytes] = None) -> str:
    """Decrypt `v1:gcm:` envelope strictly scoped to `company_id` (wrong tenant raises InvalidTag)."""
    if not envelope or not isinstance(envelope, str):
        return envelope
    if envelope.startswith(V1_PREFIX):
        parts = envelope[len(V1_PREFIX):].split(":")
        if len(parts) != 3:
            raise ValueError("Malformed v1:gcm ciphertext envelope")
        iv = base64.b64decode(parts[0])
        tag = base64.b64decode(parts[1])
        ct = base64.b64decode(parts[2])
        key = derive_tenant_key_v1(str(company_id), master_key_bytes)
        aesgcm = AESGCM(key)
        return aesgcm.decrypt(iv, ct + tag, None).decode("utf-8")
    # Transparent dual-read fallback for legacy rows
    return decrypt(envelope)


def mask_secret(value: Optional[str]) -> str:
    if not value or not isinstance(value, str):
        return ""
    if value.startswith("••••"):
        return value
    s = value.strip()
    return "••••••••" if len(s) <= 4 else f"••••{s[-4:]}"


def decrypt(encrypted_data_b64: str, master_key: Optional[str] = None, company_id: Optional[str] = None) -> str:
    """
    Dual-read decryption supporting:
      1. Canonical v1 per-tenant `v1:gcm:` envelope (when company_id provided)
      2. Legacy PBKDF2-AESGCM format (`base64(salt16 + iv16 + tag16 + ct)`)
      3. Legacy JSON plaintext rows (migration transition only)
    """
    if not encrypted_data_b64:
        return encrypted_data_b64

    if isinstance(encrypted_data_b64, str) and encrypted_data_b64.startswith(V1_PREFIX):
        if not company_id:
            raise ValueError("company_id is required to decrypt v1:gcm tenant-scoped secret")
        return decrypt_tenant_secret(company_id, encrypted_data_b64)

    stripped = encrypted_data_b64.strip()
    if stripped.startswith("{") or stripped.startswith("["):
        return encrypted_data_b64

    mk = master_key or get_master_key()
    payload = base64.b64decode(encrypted_data_b64)
    salt = payload[:SALT_LENGTH]
    iv = payload[SALT_LENGTH : SALT_LENGTH + IV_LENGTH]
    auth_tag = payload[SALT_LENGTH + IV_LENGTH : SALT_LENGTH + IV_LENGTH + TAG_LENGTH]
    ciphertext = payload[SALT_LENGTH + IV_LENGTH + TAG_LENGTH :]

    kdf = PBKDF2HMAC(
        algorithm=hashes.SHA256(),
        length=KEY_LENGTH,
        salt=salt,
        iterations=ITERATIONS,
        backend=default_backend(),
    )
    key = kdf.derive(mk.encode("utf-8"))
    aesgcm = AESGCM(key)
    decrypted = aesgcm.decrypt(iv, ciphertext + auth_tag, None)
    return decrypted.decode("utf-8")


def encrypt(text: str, master_key: Optional[str] = None, company_id: Optional[str] = None) -> str:
    """Encrypt using v1 HKDF-GCM when company_id is provided, otherwise legacy PBKDF2-GCM."""
    if not text:
        return text
    if company_id and os.getenv("VAULT_MASTER_KEY"):
        return encrypt_tenant_secret(company_id, text)

    mk = master_key or get_master_key()
    salt = os.urandom(SALT_LENGTH)
    iv = os.urandom(IV_LENGTH)
    kdf = PBKDF2HMAC(
        algorithm=hashes.SHA256(),
        length=KEY_LENGTH,
        salt=salt,
        iterations=ITERATIONS,
        backend=default_backend(),
    )
    key = kdf.derive(mk.encode("utf-8"))
    aesgcm = AESGCM(key)
    encrypted_data = aesgcm.encrypt(iv, text.encode("utf-8"), None)
    ciphertext = encrypted_data[:-TAG_LENGTH]
    auth_tag = encrypted_data[-TAG_LENGTH:]
    payload = salt + iv + auth_tag + ciphertext
    return base64.b64encode(payload).decode("utf-8")


def get_current_key_id() -> str:
    return datetime.utcnow().strftime("%Y%m")


def get_fernet_key(key_id: str = "") -> Fernet:
    master_key = get_master_key()
    key_id = key_id or get_current_key_id()
    kdf = PBKDF2HMAC(
        algorithm=hashes.SHA256(),
        length=32,
        salt=key_id.encode("utf-8"),
        iterations=100000,
        backend=default_backend(),
    )
    derived = kdf.derive(master_key.encode("utf-8"))
    return Fernet(base64.urlsafe_b64encode(derived))


def encrypt_recording_url(url: str, company_id: Optional[str] = None) -> tuple[str, str]:
    if not url:
        return url, ""
    if company_id and os.getenv("VAULT_MASTER_KEY"):
        return encrypt_tenant_secret(company_id, url), "v1:gcm"
    key_id = get_current_key_id()
    f = get_fernet_key(key_id)
    return f.encrypt(url.encode()).decode(), key_id


def decrypt_recording_url(ciphertext: str, key_id: str, company_id: Optional[str] = None) -> str:
    if not ciphertext:
        return ciphertext
    if ciphertext.startswith(V1_PREFIX) and company_id:
        return decrypt_tenant_secret(company_id, ciphertext)
    if not key_id:
        return ciphertext
    f = get_fernet_key(key_id)
    return f.decrypt(ciphertext.encode()).decode()
