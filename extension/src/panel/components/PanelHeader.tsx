import React from "react";
import { useT } from "../../i18n";
import { BrandLogo } from "../../core/design/BrandLogo";

export interface PanelHeaderProps {
  /** Icon buttons at the trailing edge (the side panel's recording settings). */
  actions?: React.ReactNode;
}

/** Sticky glass bar: content scrolls under it and fades at its edge instead of meeting a divider. */
export function PanelHeader({ actions }: PanelHeaderProps) {
  const { t } = useT();
  return <header className="panel-header ds-glass ds-scroll-edge">
    <span className="panel-brand">
      <BrandLogo height={22} title={t("panel:brandName")} />
      <span className="panel-title panel-ellipsis">{t("panel:panelTitle")}</span>
    </span>
    {actions && <span className="panel-header-actions">{actions}</span>}
  </header>;
}
