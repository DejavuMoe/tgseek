import { mount } from "svelte";
import App from "./App.svelte";
import { applyTheme, theme } from "./lib/ui.svelte";
import "./lib/styles.css";

applyTheme(theme.pref);
mount(App, { target: document.getElementById("root")! });
