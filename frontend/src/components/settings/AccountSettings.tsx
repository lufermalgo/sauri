import { User } from "lucide-react";
import { userInitials, type SessionUser } from "../../session-user";
import { Avatar, Button, Icon } from "../ui";
import { t, useT } from "../../i18n";

interface AccountSettingsProps {
  user: SessionUser | null;
  onLogout: () => void;
}

/** Same rule as the profile card: the name leads when known and the email is never renamed. */
function accountLines(user: SessionUser | null): { primary: string; secondary: string | null } {
  const primary = user?.name ?? user?.email ?? t("settings:account.fallbackName");
  const secondary = user?.name && user.email && user.email !== user.name ? user.email : null;
  return { primary, secondary };
}

/** Read-only account details; only password sessions can sign out. */
export function AccountSettings({ user, onLogout }: AccountSettingsProps) {
  const { t } = useT();
  const { primary, secondary } = accountLines(user);
  return (
    <div className="settings-stack">
      <section className="settings-section" aria-label={t("settings:categories.account.label")}>
        <div className="ui-group">
          <div className="ui-group-row settings-account">
            <Avatar initials={user ? userInitials(user) : <Icon icon={User} />} color="var(--ds-accent-line)" />
            <div className="settings-account-text">
              <span className="settings-account-name">{primary}</span>
              {secondary && <span className="settings-account-email">{secondary}</span>}
            </div>
          </div>
        </div>
        <p className="settings-footnote">{t(user?.mode === "local" ? "settings:account.localNote" : "settings:account.note")}</p>
      </section>
      {user?.mode !== "local" && (
        <section className="settings-section" aria-labelledby="settings-session-title">
          <h3 id="settings-session-title" className="ui-group-title">{t("settings:account.session")}</h3>
          <div className="ui-group">
            <div className="ui-group-row settings-control-row">
              <p className="settings-row-text settings-help">{t("settings:account.sessionHelp")}</p>
              <Button variant="secondary" size="sm" onClick={onLogout}>{t("shell:logout")}</Button>
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
