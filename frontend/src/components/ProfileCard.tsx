import type { MouseEvent } from "react";
import { Settings, User } from "lucide-react";
import { routePath, type Route } from "../router";
import { userInitials, type SessionUser } from "../session-user";
import { Avatar, Icon, Menu, MenuItem, useTooltip } from "./ui";
import type { SecondaryPaneControl } from "./useSecondaryPane";
import { t, useT } from "../i18n";

interface ProfileCardProps {
  user: SessionUser | null;
  route: Route;
  /** The settings categories pane when it can be hidden (on settings, two panes): the gear toggles it. */
  settingsPane?: SecondaryPaneControl | null;
  onNavigate: (event: MouseEvent<HTMLAnchorElement>, target: Route) => void;
  onLogout: () => void;
  /** The account menu (sign-out): only in a browser session; the desktop app has no accounts. */
  account?: boolean;
}

const SETTINGS_ROUTE: Route = { name: "settings" };

/** Display lines: the name leads when known, the email never gets replaced by an invented name. */
function profileLines(user: SessionUser | null): { primary: string; secondary: string | null } {
  const primary = user?.name ?? user?.email ?? t("shell:profile.fallbackName");
  const secondary = user?.name && user.email && user.email !== user.name ? user.email : null;
  return { primary, secondary };
}

/**
 * Bottom of the side panel: in a browser, a compact account menu (sign-out) beside the settings gear; in the
 * desktop app, only the settings row with its name.
 */
export function ProfileCard({ user, route, settingsPane = null, onNavigate, onLogout, account = true }: ProfileCardProps) {
  const { t } = useT();
  const { primary, secondary } = profileLines(user);
  const menuLabel = user ? t("shell:profile.menu", { account: secondary ? `${primary}, ${secondary}` : primary }) : primary;
  const settingsActive = route.name === "settings";
  const gearTip = useTooltip(settingsPane ? (settingsPane.hidden ? t("shell:settingsPane.show") : t("shell:settingsPane.hide")) : undefined);

  const profile = (
    <>
      <Avatar initials={user ? userInitials(user) : <Icon icon={User} />} color="var(--ds-accent-line)" />
      <span className="shell-collapsible shell-profile-text">
        <span className="shell-profile-name">{primary}</span>
        {secondary && <span className="shell-profile-email">{secondary}</span>}
      </span>
    </>
  );

  return (
    <div className={account ? "shell-profile" : "shell-profile shell-profile--app"}>
      {!account ? null : user?.mode === "local" ? (
        <div className="shell-profile-menu"><div className="shell-profile-trigger">{profile}</div></div>
      ) : (
        <Menu className="shell-profile-menu" triggerClassName="shell-profile-trigger" label={menuLabel} trigger={profile}>
          <MenuItem onSelect={onLogout}>{t("shell:logout")}</MenuItem>
        </Menu>
      )}
      {settingsPane ? (
        <span className="shell-gear-wrap">
          <button
            type="button"
            className="shell-gear"
            aria-label={t("shell:profile.settings")}
            aria-current="page"
            aria-expanded={!settingsPane.hidden}
            aria-controls={settingsPane.id}
            {...gearTip.triggerProps}
            onClick={() => { gearTip.hide(); settingsPane.toggle(); }}
          >
            <Icon icon={Settings} />
            {!account && <span className="shell-gear-label" aria-hidden="true">{t("shell:profile.settings")}</span>}
          </button>
          {gearTip.tooltip}
        </span>
      ) : (
        <a
          className="shell-gear"
          href={routePath(SETTINGS_ROUTE)}
          aria-label={t("shell:profile.settings")}
          aria-current={settingsActive ? "page" : undefined}
          onClick={(event) => onNavigate(event, SETTINGS_ROUTE)}
        >
          <Icon icon={Settings} />
          {account
            ? <span className="shell-tip-only" aria-hidden="true">{t("shell:profile.settings")}</span>
            : <span className="shell-gear-label shell-collapsible" aria-hidden="true">{t("shell:profile.settings")}</span>}
        </a>
      )}
    </div>
  );
}
