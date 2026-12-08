import { mount } from "svelte";
import App from "./App.svelte";
import { applyAccent, applyTheme, theme } from "./lib/ui.svelte";
import "./lib/i18n.svelte";
import "./lib/styles.css";

applyTheme(theme.pref);
applyAccent(theme.accent);
mount(App, { target: document.getElementById("root")! });
