import { Text } from "@earendil-works/pi-tui";
import registerPiA2aExtension from "./extension.mjs";

/** @param {Parameters<typeof registerPiA2aExtension>[0]} pi */
export default function register(pi) {
  registerPiA2aExtension(pi, undefined, (text) => new Text(text, 0, 0));
}
