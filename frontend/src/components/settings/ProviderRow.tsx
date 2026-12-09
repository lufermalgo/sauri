import { useId } from "react";
import { ChevronRight, Plus } from "lucide-react";
import type { EngineAccount, EngineKindInfo, EngineProvider } from "@sauri/shared-types";
import { Button, Icon, StatusBadge, useTooltip } from "../ui";
import { isLocalApp, processList } from "./engineLabels";
import { ProviderLogo } from "./ProviderLogo";
import type { CatalogEntry } from "./useModelCatalogs";
import { t, useT } from "../../i18n";

const BADGE_TONE = {
  active: "success",
  no_key: "progress",
  disabled: "neutral",
  unconfigured: "neutral",
} as const;

/** What the row knows of the ChatGPT account behind an account provider (asked once when the screen opens). */
export type AccountView = { status: "loading" } | { status: "ready"; account: EngineAccount } | { status: "failed" };

function accountLine(view: AccountView | undefined): string {
  if (!view || view.status === "loading") return t("engines:account.checking");
  if (view.status === "failed") return t("engines:account.notConnected");
  if (view.account.state === "connected") return t("engines:account.connectedAs", { who: view.account.account ?? "ChatGPT" });
  return view.account.error === "session_expired" ? t("engines:account.errors.session_expired") : t("engines:account.notConnected");
}

function keyLine(provider: EngineProvider, info: EngineKindInfo | undefined): string {
  if (provider.key_set) return provider.key_hint ? t("engines:card.keyShown", { hint: provider.key_hint }) : t("engines:card.keySaved");
  return info?.key_required === false && isLocalApp(provider.kind) ? t("engines:card.keyNotNeeded") : t("engines:card.keyNone");
}

/** What the provider can do for Sauri: read from the models it listed, or, when its type serves nothing yet, said so. */
function servesLine(info: EngineKindInfo | undefined, catalog: CatalogEntry | undefined): string | null {
  if (info && info.capabilities.length === 0) return t("engines:card.servesNone");
  // An account provider lists models only while signed in; the offered pairs still say what it is for.
  if (info?.auth === "account" && catalog?.status !== "ready") {
    return t("engines:card.serves", { list: processList(info.capabilities.map((entry) => entry.capability)) });
  }
  if (catalog?.status !== "ready") return null;
  return catalog.serves.length > 0 ? t("engines:card.serves", { list: processList(catalog.serves) }) : t("engines:card.servesNone");
}

function modelsLine(catalog: CatalogEntry | undefined, byAccount: boolean): string {
  if (!catalog) return t("engines:card.modelsNotAsked");
  if (catalog.status === "loading") return t("engines:card.modelsLoading");
  if (catalog.status === "failed" && byAccount) return t("engines:account.modelsFailed");
  if (catalog.status === "failed" || catalog.models.length === 0) return t("engines:card.modelsNoList");
  return t("engines:card.modelsCount", { count: catalog.models.length });
}

/** The row's «›»: opens the provider's sheet (edit, key, delete). */
function Disclosure({ label, onClick, disabled, providerId }: { label: string; onClick: () => void; disabled?: boolean; providerId: string }) {
  const tip = useTooltip(label);
  return (
    <span className="engines-provider-disclosure">
      <button
        type="button"
        className="ui-icon-button ui-icon-button--quiet engines-provider-edit"
        aria-label={label}
        data-provider={providerId}
        disabled={disabled}
        {...tip.triggerProps}
        onClick={onClick}
      >
        <Icon icon={ChevronRight} />
      </button>
      {tip.tooltip}
    </span>
  );
}

interface ProviderRowProps {
  provider: EngineProvider;
  kinds: EngineKindInfo[];
  /** What the provider answered when asked for its models, if it was asked. */
  catalog: CatalogEntry | undefined;
  busy: boolean;
  /** The ChatGPT account state, for providers that sign in with an account instead of a key. */
  account?: AccountView;
  onToggle: (enabled: boolean) => void;
  onEdit: () => void;
  onConnect?: () => void;
  onDisconnect?: () => void;
}

/** A linked provider as one row of the grouped list: logo, name and state in words, its address, key hint and model
 * count, the processes using it, then the on/off switch and «›» in the row's own control cell (deleting lives in the
 * sheet «›» opens). Off providers are dimmed. */
export function ProviderRow({
  provider, kinds, catalog, busy, account, onToggle, onEdit, onConnect, onDisconnect,
}: ProviderRowProps) {
  const { t } = useT();
  const titleId = `engines-provider-${provider.id}`;
  const info = kinds.find((candidate) => candidate.kind === provider.kind);
  const kindLabel = t(`engines:kinds.${provider.kind}.label`);
  const dimmed = provider.status === "disabled";
  const serves = servesLine(info, catalog);
  const byAccount = info?.auth === "account";
  const connected = account?.status === "ready" && account.account.state === "connected";

  return (
    <li className={`ui-group-row engines-list-item engines-provider${dimmed ? " engines-provider--off" : ""}`} aria-labelledby={titleId}>
      <ProviderLogo kind={provider.kind} name={kindLabel} size="sm" />
      <div className="engines-provider-main">
        <div className="engines-provider-head">
          <h4 id={titleId} className="engines-provider-name">{provider.label}</h4>
          {provider.label !== kindLabel && <span className="engines-provider-kind">{kindLabel}</span>}
          <StatusBadge tone={BADGE_TONE[provider.status]} dot>{t(`engines:statuses.${provider.status}`)}</StatusBadge>
        </div>
        <dl className="engines-facts">
          <div className="engines-facts-address">
            <dt>{t("engines:card.address")}</dt>
            <dd className="engines-facts-mono" title={provider.base_url ?? undefined}>{provider.base_url ?? t("engines:card.noAddress")}</dd>
          </div>
          <div>
            <dt>{byAccount ? t("engines:account.row") : t("engines:card.key")}</dt>
            <dd className={provider.key_set && !byAccount ? "engines-facts-mono" : undefined}>
              {byAccount ? accountLine(account) : keyLine(provider, info)}
            </dd>
          </div>
          <div>
            <dt>{t("engines:card.models")}</dt>
            <dd>{modelsLine(catalog, byAccount)}</dd>
          </div>
        </dl>
        <p className="engines-provider-usage">
          {serves && <span>{serves}</span>}
          <span>{provider.used_by.length > 0 ? t("engines:card.usedBy", { list: processList(provider.used_by) }) : t("engines:card.unused")}</span>
        </p>
        {byAccount && (
          <>
            <p className="engines-provider-note">{t("engines:account.unofficial")}</p>
            <div className="engines-provider-account">
              <Button
                variant={connected ? "ghost" : "secondary"}
                size="sm"
                disabled={busy || !account || account.status === "loading"}
                aria-label={
                  connected
                    ? t("engines:account.disconnectLabel", { name: provider.label })
                    : t("engines:account.connectLabel", { name: provider.label })
                }
                onClick={connected ? onDisconnect : onConnect}
              >
                {connected ? t("engines:account.disconnect") : t("engines:account.connect")}
              </Button>
            </div>
          </>
        )}
      </div>
      <div className="engines-provider-controls">
        <button
          type="button"
          role="switch"
          className="ui-switch"
          aria-checked={provider.enabled}
          aria-labelledby={titleId}
          disabled={busy}
          onClick={() => onToggle(!provider.enabled)}
        />
        {/* The switch's state in words (its name is the provider's; the state is aria-checked). */}
        <span className="engines-provider-state" aria-hidden="true">{provider.enabled ? t("engines:card.on") : t("engines:card.off")}</span>
        <Disclosure label={t("engines:card.edit", { name: provider.label })} providerId={provider.id} disabled={busy} onClick={onEdit} />
      </div>
    </li>
  );
}

/** The last row of the list: the one way to link a provider, of any kind. Its hint says what can be added. */
export function AddProviderRow({ onAdd, disabled }: { onAdd: () => void; disabled?: boolean }) {
  const { t } = useT();
  const ids = useId();
  return (
    <li className="ui-group-row engines-list-item engines-add-item">
      <button
        type="button"
        className="engines-add-row"
        disabled={disabled}
        aria-labelledby={`${ids}-label`}
        aria-describedby={`${ids}-hint`}
        onClick={onAdd}
      >
        <span className="engines-add-row-icon" aria-hidden="true"><Icon icon={Plus} size={14} /></span>
        <span className="engines-add-row-text">
          <span id={`${ids}-label`} className="engines-add-row-label">{t("engines:add")}</span>
          <span id={`${ids}-hint`} className="engines-add-row-hint">{t("engines:addHint")}</span>
        </span>
      </button>
    </li>
  );
}
