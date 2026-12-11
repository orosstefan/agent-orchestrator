// Calls the real Herdr binary from the Nix shell through the adapter.
import { createHerdr } from "./index.ts";

const mux = createHerdr();
console.log(`${mux.name} ${mux.version()}`);
