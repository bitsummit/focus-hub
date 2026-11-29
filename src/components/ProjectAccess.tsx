import { useCallback, useEffect, useState } from "react";
import { t, translateError } from "../i18n";
import { niceDate } from "../lib/dates";
import { type ApiRead, type WorkspaceListing } from "../lib/workspaces";

type Member = { id: string; email: string; display_name: string; role: WorkspaceListing["role"] };
type Invitation = { id: string; email: string; expires_at: string };
type Directory = { invitations: Invitation[]; members: Member[] };

export type ProjectAccessProps = { read: ApiRead; csrfToken: string };

const roleNames: Record<Member["role"], string> = {
  owner: "Propietario",
  admin: "Administrador",
  member: "Colaborador",
};

export function ProjectAccess({ read, csrfToken, timezone }: ProjectAccessProps & { timezone: string }) {
  const [directory, setDirectory] = useState<Directory>();
  const [email, setEmail] = useState("");
  const [link, setLink] = useState<{ url: string; email: string }>();
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const reload = useCallback(async () => {
    setDirectory(await read("/api/invitations"));
  }, [read]);
  useEffect(() => {
    const load = () => void reload().catch(error => setError(error.message));
    load();
    window.addEventListener("focus", load);
    return () => window.removeEventListener("focus", load);
  }, [reload]);
  const change = async (path: string, init: RequestInit, onSaved?: (data: any) => void) => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await read(path, {
        ...init,
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
      });
      onSaved?.(result);
      await reload();
    } catch (error) {
      setError((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="panel collaboration-panel" aria-labelledby="project-access">
      <h2 id="project-access">{t("Acceso al proyecto")}</h2>
      <form className="collaboration-form" onSubmit={(event) => {
        event.preventDefault();
        const invitee = email.trim().toLowerCase();
        void change("/api/invitations", {
          method: "POST",
          body: JSON.stringify({ email: invitee }),
        }, ({ token }: { token: string }) => {
          const url = new URL("/", location.origin);
          url.hash = new URLSearchParams({ invitacion: token }).toString();
          setLink({ url: url.href, email: invitee });
          setEmail("");
        });
      }}>
        <label>{t("Correo de la persona invitada")}
          <input type="email" maxLength={254} required value={email}
            autoComplete="off" onChange={event => setEmail(event.target.value)} />
        </label>
        <button className="button primary" disabled={busy || !email.trim()}>{t("Generar invitación")}</button>
      </form>
      {link && (
        <div className="collaboration-form invitation-link">
          <label>{t("Enlace para {0}", link.email)}
            <input readOnly value={link.url} onFocus={event => event.currentTarget.select()} />
          </label>
          <button className="button" type="button" onClick={async () => {
            try {
              await navigator.clipboard.writeText(link.url);
              setNotice("Enlace copiado.");
            } catch {
              setNotice("Selecciona el enlace y cópialo manualmente.");
            }
          }}>{t("Copiar enlace")}</button>
          <p className="muted">{t("Envía el enlace a la persona invitada. Solo se puede usar una vez.")}</p>
        </div>
      )}
      {notice && <p role="status" className="muted">{t(notice)}</p>}
      {error && <p role="alert" className="error-text">{translateError(error)}</p>}
      {directory && <>
        <h3>{t("Miembros")}</h3>
        <ul className="collaboration-list">
          {directory.members.map(member => (
            <li key={member.id}>
              <div>
                <strong>{member.display_name}</strong>
                <span className="muted">{member.email} · {t(roleNames[member.role])}</span>
              </div>
              {member.role === "member" && (
                <button className="button" type="button" disabled={busy}
                  aria-label={t("Retirar acceso a {0}", member.display_name)}
                  onClick={() => {
                    if (!window.confirm(t("¿Retirar el acceso a {0}?", member.email))) return;
                    void change("/api/members/" + encodeURIComponent(member.id), { method: "DELETE" });
                  }}>{t("Retirar acceso")}</button>
              )}
            </li>
          ))}
        </ul>
        {directory.invitations.length > 0 && <>
          <h3>{t("Invitaciones pendientes")}</h3>
          <ul className="collaboration-list">
            {directory.invitations.map(invite => (
              <li key={invite.id}>
                <div>
                  <strong>{invite.email}</strong>
                  <span className="muted">{t("Caduca el {0}", niceDate(invite.expires_at, timezone))}</span>
                </div>
                <button className="button" type="button" disabled={busy}
                  aria-label={t("Anular invitación para {0}", invite.email)}
                  onClick={() => void change("/api/invitations/" + encodeURIComponent(invite.id),
                    { method: "DELETE" }, () => {
                      setLink(current => current?.email === invite.email ? undefined : current);
                    })}>{t("Anular")}</button>
              </li>
            ))}
          </ul>
        </>}
      </>}
    </section>
  );
}

export function SharedProjectForm({ onCreate, onClose }: {
  onCreate: (name: string) => Promise<void>;
  onClose: () => void;
}) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return (
    <form className="entity-form panel" onSubmit={async (event) => {
      event.preventDefault();
      setBusy(true);
      setError("");
      try {
        await onCreate(name.trim());
      } catch (error) {
        setError((error as Error).message);
        setBusy(false);
      }
    }}>
      <h3>{t("Nuevo proyecto compartido")}</h3>
      <p className="muted">{t("Las personas que invites podrán trabajar en las mismas tareas e hitos.")}</p>
      <label>{t("Nombre del proyecto")}
        <input autoFocus required maxLength={250} value={name}
          onChange={event => setName(event.target.value)} />
      </label>
      {error && <p className="error-text" role="alert">{translateError(error)}</p>}
      <div className="dialog-actions">
        <button type="button" className="button" onClick={onClose} disabled={busy}>{t("Cancelar")}</button>
        <button className="button primary" disabled={busy || !name.trim()}>
          {t(busy ? "Creando…" : "Crear proyecto compartido")}
        </button>
      </div>
    </form>
  );
}
