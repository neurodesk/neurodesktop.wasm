import { descriptorId, type Descriptor } from "../container/descriptor.ts";
import antsN4Json from "./ants-n4.json";
import antsSynJson from "./ants-syn.json";
import dcm2niixJson from "./dcm2niix.json";
import fslBetJson from "./fsl-bet.json";
import fslFastJson from "./fsl-fast.json";
import fslFlirtJson from "./fsl-flirt.json";
import fslFslstatsJson from "./fsl-fslstats.json";
import niftyregAladinJson from "./niftyreg-aladin.json";
import niimathJson from "./niimath.json";

/** Single shared registry of verified arm64 Boutiques tool descriptors across all views. */
export const TOOL_DESCRIPTORS: readonly Descriptor[] = [
  niimathJson,
  fslBetJson,
  fslFlirtJson,
  fslFastJson,
  fslFslstatsJson,
  antsN4Json,
  antsSynJson,
  niftyregAladinJson,
  dcm2niixJson,
].map((raw) => {
  const d = raw as unknown as Descriptor;
  return { ...d, id: descriptorId(d) };
});

/** Lookup a descriptor by its stable `id` (or legacy display `name`). */
export function findToolDescriptor(idOrName: string): Descriptor | undefined {
  return TOOL_DESCRIPTORS.find((d) => d.id === idOrName || d.name === idOrName);
}

/** All descriptors grouped by their `container-image.image` alias. */
export const TOOL_DESCRIPTORS_BY_IMAGE: ReadonlyMap<string, readonly Descriptor[]> = (() => {
  const map = new Map<string, Descriptor[]>();
  for (const d of TOOL_DESCRIPTORS) {
    const image = d["container-image"].image;
    const list = map.get(image) ?? [];
    list.push(d);
    map.set(image, list);
  }
  return map;
})();
