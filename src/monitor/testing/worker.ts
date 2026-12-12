import { serve } from "../worker";
import { fixtureSource } from "./fixture";

await serve(process.argv[2], [fixtureSource(process.argv[3])]);
