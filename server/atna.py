"""ATNA audit emission for SIGMA.

SIGMA is a separate node in ATNA terms: its own AuditSourceID, reporting to the
Audit Record Repository directly over syslog. It has no database of its own, and
routing audit records through FlowSIGMA's spool would mean giving an imaging
viewer a PostgreSQL dependency purely to write audit rows.

TRADE-OFF, stated rather than buried: no spool means no retry. If the repository
is unreachable the record is logged locally at ERROR and lost. The platform's
other services spool to PostgreSQL and survive an outage; SIGMA does not. If that
matters more than the missing dependency, the alternative is the shared spool —
SIGMA now ships only alongside ewocs5, so the dependency is available.

Configuration (disabled unless ATNA_ENABLED=true). docker-compose.yml sets
these; the code defaults below (TCP 5052, no TLS) only suit bring-up, and the
repository has TCP off since 2026-10-22:
    ATNA_ENABLED=true
    ATNA_ARR_HOST=host.containers.internal
    ATNA_ARR_PORT=5051
    ATNA_ARR_TLS=true
    ATNA_CLIENT_CERT / ATNA_CLIENT_KEY / ATNA_CA_CERT   # pki/sigma-imaging.*
"""

import logging
import os
import socket
import ssl
from datetime import datetime, timezone

logger = logging.getLogger(__name__)

ENABLED = os.getenv("ATNA_ENABLED", "false").lower() == "true"
HOST = os.getenv("ATNA_ARR_HOST", "127.0.0.1")
PORT = int(os.getenv("ATNA_ARR_PORT", "5052"))
USE_TLS = os.getenv("ATNA_ARR_TLS", "false").lower() == "true"
TIMEOUT = float(os.getenv("ATNA_ARR_TIMEOUT_S", "10"))

SOURCE_ID = os.getenv("ATNA_SOURCE_ID_SIGMA", "sigma-imaging")
SITE_ID = os.getenv("ATNA_ENTERPRISE_SITE_ID", "FlowSIGMA")
APP_NAME = "SIGMA"
DEFAULT_PRI = 85  # facility 10 (security), severity 5 (notice)

EVENT_INSTANCES_ACCESSED = ("110107", "DICOM Instances Accessed")
EVENT_QUERY = ("110112", "Query")
EVENT_EXPORT = ("110106", "Export")
ID_TYPE_STUDY = ("110180", "Study Instance UID")
ID_TYPE_PATIENT = ("2", "Patient Number")

ACTION_READ, ACTION_EXECUTE = "R", "E"
OUTCOME_SUCCESS, OUTCOME_MINOR, OUTCOME_SERIOUS = "0", "4", "8"


def _esc(value):
    if value is None:
        return ""
    text = str(value)
    for a, b in (("&", "&amp;"), ("<", "&lt;"), (">", "&gt;"), ('"', "&quot;"), ("'", "&apos;")):
        text = text.replace(a, b)
    return "".join(c for c in text if c >= " " or c in "\t\n\r")


def _attr(name, value):
    return "" if value in (None, "") else ' {}="{}"'.format(name, _esc(value))


def build_message(event, action, participants, objects=(), outcome=OUTCOME_SUCCESS):
    stamp = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    code, display = event

    parts = ['<?xml version="1.0" encoding="UTF-8"?><AuditMessage>']
    parts.append(
        '<EventIdentification EventActionCode="{}" EventDateTime="{}" EventOutcomeIndicator="{}">'
        '<EventID csd-code="{}" codeSystemName="DCM" displayName="{}"/>'
        "</EventIdentification>".format(_esc(action), stamp, _esc(outcome), _esc(code), _esc(display))
    )
    for p in participants:
        roles = "".join(
            '<RoleIDCode csd-code="{0}" codeSystemName="DCM" displayName="{0}"/>'.format(_esc(r))
            for r in p.get("role_codes", ())
        )
        parts.append(
            '<ActiveParticipant UserID="{}"{}{} UserIsRequestor="{}"{}{}>{}</ActiveParticipant>'.format(
                _esc(p.get("user_id", "anonymous")),
                _attr("AlternativeUserID", p.get("alt_user_id")),
                _attr("UserName", p.get("user_name")),
                "true" if p.get("is_requestor", True) else "false",
                _attr("NetworkAccessPointID", p.get("network_id")),
                _attr("NetworkAccessPointTypeCode", p.get("network_type")),
                roles,
            )
        )
    # RFC 3881 §5.4 spells this AuditEnterpriseSiteID. The obvious-looking
    # EnterpriseSiteID is silently discarded by the repository.
    parts.append(
        '<AuditSourceIdentification AuditSourceID="{}"{}/>'.format(
            _esc(SOURCE_ID), _attr("AuditEnterpriseSiteID", SITE_ID)
        )
    )
    for o in objects:
        if not o.get("id"):
            continue
        id_code, id_display = o.get("id_type", ID_TYPE_STUDY)
        parts.append(
            '<ParticipantObjectIdentification ParticipantObjectID="{}"{}{}>'
            '<ParticipantObjectIDTypeCode csd-code="{}" codeSystemName="DCM" displayName="{}"/>'
            "</ParticipantObjectIdentification>".format(
                _esc(o["id"]),
                _attr("ParticipantObjectTypeCode", o.get("type_code", "2")),
                _attr("ParticipantObjectTypeCodeRole", o.get("type_code_role", "3")),
                _esc(id_code), _esc(id_display),
            )
        )
    parts.append("</AuditMessage>")
    return "".join(parts)


def _frame(xml, pri=DEFAULT_PRI):
    """RFC 5424 header, octet-counted per RFC 5425 §4.3."""
    header = "<{}>1 {} {} {} {} ATNA - ".format(
        pri,
        datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        socket.gethostname(),
        APP_NAME,
        os.getpid(),
    )
    message = (header + xml).encode("utf-8")
    # Length is in OCTETS. A non-ASCII patient name makes octets and characters
    # differ, and a wrong count desynchronises the repository's parser.
    return str(len(message)).encode("ascii") + b" " + message


def send(xml, pri=DEFAULT_PRI):
    """One record, one connection.

    Deliberately not batched: OpenHIM's TCP listener treats a connection as a
    single message, so two frames on one connection are both dropped silently.
    Measured 2026-09-08 — see atna/README.md.
    """
    sock = socket.create_connection((HOST, PORT), timeout=TIMEOUT)
    try:
        if USE_TLS:
            context = ssl.create_default_context(cafile=os.getenv("ATNA_CA_CERT") or None)
            cert, key = os.getenv("ATNA_CLIENT_CERT"), os.getenv("ATNA_CLIENT_KEY")
            if cert and key:
                context.load_cert_chain(cert, key)
            if os.getenv("ATNA_ARR_INSECURE", "false").lower() == "true":
                context.check_hostname = False
                context.verify_mode = ssl.CERT_NONE
            sock = context.wrap_socket(sock, server_hostname=HOST)
        sock.sendall(_frame(xml, pri))
    finally:
        sock.close()


def emit(event, action, participants, objects=(), outcome=OUTCOME_SUCCESS):
    """Build and send. Never raises into a request path.

    Unlike the spooling services, a failure here loses the record — there is no
    local buffer. It is logged at ERROR so the loss is visible.
    """
    if not ENABLED:
        return False
    try:
        send(build_message(event, action, participants, objects, outcome))
        return True
    except Exception as exc:  # noqa: BLE001
        logger.error("AUDIT RECORD LOST (no local spool): %s", exc)
        return False


def participant_from_request(request, claims=None):
    """ActiveParticipant for an authenticated SIGMA request.

    The handoff token carries the reviewer who opened the study, so an imaging
    access is attributable to a person rather than to a viewer process.
    """
    claims = claims or getattr(getattr(request, "state", None), "claims", None) or {}
    client = request.client.host if getattr(request, "client", None) else None
    return {
        "user_id": claims.get("userId") or "anonymous",
        "alt_user_id": claims.get("username"),
        "user_name": claims.get("username"),
        "network_id": client,
        "network_type": "2",
        "role_codes": ["110150"],  # Application
        "is_requestor": True,
    }


if __name__ == "__main__":
    xml = build_message(
        EVENT_INSTANCES_ACCESSED, ACTION_READ,
        [{"user_id": "u-1", "alt_user_id": "dr_smith", "network_id": "10.0.0.9", "network_type": "2"}],
        [{"id": "1.2.840.113619.2.55", "id_type": ID_TYPE_STUDY}],
    )
    assert 'csd-code="110107"' in xml
    assert 'UserID="u-1"' in xml
    assert "AuditEnterpriseSiteID=" in xml
    assert " EnterpriseSiteID=" not in xml
    assert 'csd-code="110180"' in xml

    framed = _frame(xml)
    length, _, rest = framed.partition(b" ")
    assert int(length) == len(rest), "octet count matches the framed message"

    unicode_xml = build_message(EVENT_QUERY, ACTION_EXECUTE, [{"user_id": "Ünicode"}], [])
    f2 = _frame(unicode_xml)
    n2, _, r2 = f2.partition(b" ")
    assert int(n2) == len(r2), "octet count correct for non-ASCII"

    print("atna.py self-check passed (7 assertions)")
