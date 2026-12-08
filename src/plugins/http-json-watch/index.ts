import { watchProvider } from "../watch-provider";
import { httpJsonWatch } from "./template";

export const httpJsonWatchPlugin = watchProvider("http-json-watch", httpJsonWatch);
