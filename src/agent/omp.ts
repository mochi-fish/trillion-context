import "../env-compat.js"; // trillion-context: fold TRILLION_* env names first (before any module reads the environment)
import { createBiliPlugin } from "./pi.js";

export default createBiliPlugin("omp");
