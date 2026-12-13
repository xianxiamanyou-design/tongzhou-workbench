export interface DeepSeekPackageMetadata {
  name:string;
  version:string;
  manifestPath:string;
  manifestSha256:string;
  entryPath:string;
  entrySha256:string;
}
/** Local paths and hashes only. Neither publisher authentication nor loading. */
export interface DeepSeekConfigurationRuntime {
  kind:'static-package-metadata';
  profilePath:string;
  runtime:DeepSeekPackageMetadata;
  packages:Array<DeepSeekPackageMetadata & {source:'profile'|'installation'}>;
  desktop?:{layout:'macos-asar';archivePath:string;archiveSha256:string;archiveBytes:number;version:string;manifestSha256:string;mainSha256:string;descriptorSha256:string};
  loaded:false;
  publisherVerified:false;
}
export function inspectDeepSeekConfigurationRuntime(options:{profilePath:string;runtimeManifestPath?:string}):DeepSeekConfigurationRuntime;
