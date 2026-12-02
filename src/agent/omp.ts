import "../env-compat.js"; // trillion-context: fold TRILLION_* env names first (before any module reads the environment)
import { createTrillionPlugin } from "./pi.js";

export default createTrillionPlugin("omp");
