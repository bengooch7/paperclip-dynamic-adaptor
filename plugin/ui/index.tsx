import {
  useHostNavigation,
  type PluginPageProps,
  type PluginSidebarProps,
} from "@paperclipai/plugin-sdk/ui";
import { SeatsPage } from "./SeatsPage.js";

export function InferenceSeatsPage(props: PluginPageProps) {
  return <SeatsPage {...props} />;
}

export function InferenceSeatsSidebar(_props: PluginSidebarProps) {
  const nav = useHostNavigation();
  const links = nav.linkProps("/inference");

  return (
    <a
      {...links}
      style={{
        display: "flex",
        alignItems: "center",
        minHeight: 44,
        padding: "0 12px",
        borderRadius: 6,
        fontSize: 14,
        fontWeight: 500,
        textDecoration: "none",
        color: "inherit",
      }}
    >
      Inference Seats
    </a>
  );
}
