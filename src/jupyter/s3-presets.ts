export interface PublicS3Preset {
  label: string;
  bucketUrl: string;
  prefix: string;
}

export const CURATED_S3_PRESETS: PublicS3Preset[] = [
  {
    label: "OpenNeuro ds000001 (S3)",
    bucketUrl: "https://s3.amazonaws.com/openneuro.org",
    prefix: "ds000001/",
  },
  {
    label: "FCP-INDI ABIDE Phenotypic (S3)",
    bucketUrl: "https://fcp-indi.s3.amazonaws.com",
    prefix: "data/Projects/ABIDE_Initiative/",
  },
];
