import { useState } from "react";
import { ArrowUpRight } from "lucide-react";
import { type Session } from "../../shared/contracts";
import { BrandLogo } from "../components/BrandLogo";
import { BRAND_TAGLINE } from "../brand";
import { t as tr, translateError } from "../i18n";
import { type ApiRead, type SharedProjectLocation } from "../lib/workspaces";

export function LoginPage({
  read,
  session,
  invitation,
  startupError,
  onLogin,
  onLogout,
  onDismiss,
  onAccept,
}: {
  read: ApiRead;
  session: Session | null;
  invitation: string;
  startupError: string;
  onLogin: (s: Session) => Promise<void>;
  onLogout: () => Promise<void>;
  onDismiss: () => void;
  onAccept: (project: SharedProjectLocation) => void;
}) {
  const [email, setEmail] = useState(""),
    [password, setPassword] = useState(""),
    [name, setName] = useState(""),
    [existing, setExisting] = useState(false),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const accepting = !!invitation && (!!session || !existing);
  return (
    <div className="login-layout">
      <section className="login-story">
        <div className="login-brand-lockup">
          <BrandLogo size="large" />
          <p className="brand-tagline" lang="en">{BRAND_TAGLINE}</p>
        </div>
        <div className="login-story-copy">
          <h1 className="login-headline"><span>{tr("Tareas,")}</span><span>{tr("proyectos y")}</span><span>{tr("progreso.")}</span></h1>
          <p>{tr("Captura, organiza y consulta tu trabajo.")}<br />{tr("Tus tareas y su historial, en un solo lugar.")}</p>
        </div>
      </section>
      <section className="login-form">
        <div>
          <h2>{tr(accepting ? "Únete al proyecto" : "Bienvenido de nuevo")}</h2>
          {accepting && (
            <p>{session
              ? tr("Aceptarás la invitación con {0}.", session.user.email)
              : tr("Crea tu cuenta con el correo al que te enviaron la invitación.")}</p>
          )}
          {invitation && !accepting && <p>{tr("Inicia sesión con la cuenta que recibió la invitación.")}</p>}
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              setBusy(true);
              setError("");
              try {
                const headers = new Headers({ "Content-Type": "application/json" });
                if (accepting && session) headers.set("X-CSRF-Token", session.csrfToken);
                else {
                  const challenge = await read("/api/session/challenge");
                  headers.set("X-Login-CSRF", challenge.loginToken);
                }
                if (accepting) {
                  const body = session
                    ? { token: invitation }
                    : { token: invitation, email, password, display_name: name };
                  const project: SharedProjectLocation = await read("/api/invitations/accept", {
                    method: "POST", headers, body: JSON.stringify(body),
                  });
                  onAccept(project);
                  return;
                }
                const s: Session = await read("/api/session", {
                  method: "POST",
                  headers,
                  body: JSON.stringify({ email, password }),
                });
                setPassword("");
                await onLogin(s);
              } catch (e) {
                setError((e as Error).message);
              } finally {
                setBusy(false);
              }
            }}
          >
            {accepting && !session && (
              <label>{tr("Nombre visible")}<input autoComplete="name" maxLength={120} required
                value={name} onChange={event => setName(event.target.value)} /></label>
            )}
            {!session && <>
              <label>{tr("Correo electrónico")}<input
                type="email"
                autoComplete="username"
                maxLength={254}
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </label>
            <label>{tr("Contraseña")}<input
                type="password"
                autoComplete={accepting ? "new-password" : "current-password"}
                minLength={accepting ? 12 : undefined}
                maxLength={256}
                aria-describedby={accepting ? "invitation-password-help" : undefined}
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </label>
            {accepting && <small id="invitation-password-help">{tr("Mínimo 12 caracteres.")}</small>}
            </>}
            {(error || startupError) && (
              <p role="alert" className="error-text">
                {translateError(error || startupError)}
              </p>
            )}
            <button className="button primary" disabled={busy}>
              {accepting
                ? tr(busy ? "Aceptando…" : "Aceptar invitación")
                : tr(busy ? "Entrando…" : "Entrar en mi espacio")}
              <ArrowUpRight size={17} />
            </button>
          </form>
          {invitation ? (
            <div className="collaboration-actions login-invitation-actions">
              {session ? <button type="button" className="text-button" disabled={busy} onClick={async () => {
                setBusy(true);
                setError("");
                try {
                  await onLogout();
                  setExisting(true);
                } catch (error) {
                  setError((error as Error).message);
                } finally {
                  setBusy(false);
                }
              }}>{tr("Usar otra cuenta")}</button> :
                <button type="button" className="text-button" disabled={busy} onClick={() => {
                  setError("");
                  setPassword("");
                  setExisting(!existing);
                }}>{tr(existing ? "Crear una cuenta" : "Ya tengo una cuenta")}</button>}
              <button type="button" className="text-button" disabled={busy} onClick={onDismiss}>
                {tr(session ? "Volver a Focus." : "Volver al inicio de sesión")}
              </button>
            </div>
          ) : <p className="login-help">{tr("El acceso a Focus. es por invitación.")}</p>}
        </div>
      </section>
    </div>
  );
}
