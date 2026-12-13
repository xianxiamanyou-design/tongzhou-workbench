/** Official SHASUMS256.txt for Node 24.16.0; downloads require a user click. */
const version = '24.16.0';
const archives = {
  'darwin-arm64': ['node-v24.16.0-darwin-arm64.tar.gz', '39189dab4eeb15706c424af0ac08a3044c9e48f7db12a7d77f6b7aafc7dd5df6'],
  'darwin-x64': ['node-v24.16.0-darwin-x64.tar.gz', '298b4c7b3cb80765c8703e42b90324a4ece3b6634947b89e769c3c980ab55185'],
  'win32-x64': ['node-v24.16.0-win-x64.zip', 'edaca9bd58ec8e92037dac4e877d52f6b8f430b81c18b57e264b4e2fb111cd56'],
};
export const runtimePins = Object.freeze(Object.fromEntries(Object.entries(archives).map(([target, [archive, sha256]]) =>
  [target, Object.freeze({version, archive, url: `https://nodejs.org/dist/v${version}/${archive}`, sha256})])));
/** SHA-256 of bin/node (Mac) or node.exe, independently read from the pinned official archives. */
export const runtimeExecutableHashes = Object.freeze({
  'darwin-arm64': '1ee75375e33b94fc34b3b19aede049e11dae90efb63b374dc96d6bdace70c4b8',
  'darwin-x64': '47483a524a057d93e246bb0e63867e2b4d189810aef53a6978d9e708a3d0f453',
  'win32-x64': 'b3094d0b49f9ad602262a9921551737bb97637c05dd357a06ae98188d7290aa3',
});
/** Canonical complete npm subtree from those same verified official archives. */
export const runtimeNpmTreeHashes = Object.freeze({
  'darwin-arm64': 'a81a260d08e40ac06f27af8d9c4ecfce8b4e33bc0fa81cad1ac169ec1fc666ce',
  'darwin-x64': 'a81a260d08e40ac06f27af8d9c4ecfce8b4e33bc0fa81cad1ac169ec1fc666ce',
  'win32-x64': '8e132afac135d3a8780a24a224850a182e965b04237a82b549305a767155a60c',
});
