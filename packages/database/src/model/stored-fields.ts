import { contentLinkFieldModel } from "./content-links";
import { builtInFieldModels } from "./built-in";
import { resourceFieldModels } from "./resource-fields";
import type { AnyConfigFieldModel } from "./content-refs";

export const storedFieldModels: readonly AnyConfigFieldModel[] = [
  ...builtInFieldModels,
  ...resourceFieldModels,
  contentLinkFieldModel,
];
