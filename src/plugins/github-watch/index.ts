import { watchProvider } from "../watch-provider";
import { githubSecurityWatch } from "./template";

export const githubWatchPlugin = watchProvider("github-watch", githubSecurityWatch);
