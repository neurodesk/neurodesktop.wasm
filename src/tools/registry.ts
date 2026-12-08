import { descriptorId, validateDescriptor, type Descriptor } from "../container/descriptor.ts";
import antsApplyTransformsJson from "./ants-apply-transforms.json" with { type: "json" };
import antsN4Json from "./ants-n4.json" with { type: "json" };
import antsSynJson from "./ants-syn.json" with { type: "json" };
import dcm2niixJson from "./dcm2niix.json" with { type: "json" };
import dwidenoise2Json from "./dwidenoise2.json" with { type: "json" };
import fslBetJson from "./fsl-bet.json" with { type: "json" };
import fslClusterJson from "./fsl-cluster.json" with { type: "json" };
import fslDtifitJson from "./fsl-dtifit.json" with { type: "json" };
import fslFastJson from "./fsl-fast.json" with { type: "json" };
import fslFlirtJson from "./fsl-flirt.json" with { type: "json" };
import fslFslmathsJson from "./fsl-fslmaths.json" with { type: "json" };
import fslFslmeantsJson from "./fsl-fslmeants.json" with { type: "json" };
import fslFslmergeJson from "./fsl-fslmerge.json" with { type: "json" };
import fslFslreorient2stdJson from "./fsl-fslreorient2std.json" with { type: "json" };
import fslFslroiJson from "./fsl-fslroi.json" with { type: "json" };
import fslFslsplitJson from "./fsl-fslsplit.json" with { type: "json" };
import fslFslstatsJson from "./fsl-fslstats.json" with { type: "json" };
import fslMcflirtJson from "./fsl-mcflirt.json" with { type: "json" };
import fslSusanJson from "./fsl-susan.json" with { type: "json" };
import niftyregAladinJson from "./niftyreg-aladin.json" with { type: "json" };
import niimathJson from "./niimath.json" with { type: "json" };
import pydefaceJson from "./pydeface.json" with { type: "json" };
import synthstripJson from "./synthstrip.json" with { type: "json" };

/** Single shared registry of verified arm64 Boutiques tool descriptors across all views. */
export const TOOL_DESCRIPTORS: readonly Descriptor[] = [
  niimathJson,
  fslBetJson,
  fslFslreorient2stdJson,
  fslFlirtJson,
  fslFastJson,
  fslFslmathsJson,
  fslFslmergeJson,
  fslFslroiJson,
  fslFslsplitJson,
  fslFslstatsJson,
  fslFslmeantsJson,
  fslClusterJson,
  fslSusanJson,
  fslMcflirtJson,
  fslDtifitJson,
  synthstripJson,
  dwidenoise2Json,
  antsN4Json,
  antsSynJson,
  antsApplyTransformsJson,
  niftyregAladinJson,
  pydefaceJson,
  dcm2niixJson,
].map((raw) => {
  const d = raw as unknown as Descriptor;
  const normalized: Descriptor = { ...d, id: descriptorId(d) };
  validateDescriptor(normalized);
  return normalized;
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
