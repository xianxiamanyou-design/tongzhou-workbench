import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';

const source=readFileSync(resolve('scripts/distribution/mac/TongzhouSetup.swift'),'utf8');
function declaration(token:string){
 const start=source.indexOf(token);if(start<0)throw Error(`Missing Swift declaration: ${token}`);
 let at=source.indexOf('{',start),depth=1;for(++at;at<source.length&&depth;at++){if(source[at]==='{')depth++;if(source[at]==='}')depth--;}
 return source.slice(start,at);
}

describe.runIf(process.platform==='darwin')('actual Swift runtime publication and recovery, synthetic archive and no GUI/runtime execution',()=>{
 let root:string,binary:string;
 beforeAll(()=>{
  // Foundation canonicalizes /private/var URLs to /var. The actual installer
  // rejects linked ancestors, so these tiny fixtures use an ordinary local path.
  const area=resolve('.local/project-audit-20261026/files');mkdirSync(area,{recursive:true,mode:0o700});
  root=realpathSync(mkdtempSync(join(area,'swift-runtime-')));const cache=join(area,'swift-runtime-cache');mkdirSync(cache,{recursive:true,mode:0o700});binary=join(root,'check');
  const helpers=['enum SetupError:','func fail(','func digest(','func posixMetadata(','func safeDirectory(','func privateDirectory(','func ordinaryBytes(','func runtimeFiles(',
   ...['func runtimeEntryExists(','func runtimeReceiptBytes(','func syncRuntimeEntry(','func preparedRuntimeDirectory('].filter(token=>source.includes(token))].map(declaration).join('\n');
  const program=String.raw`
import Foundation
import CryptoKit
import Darwin
let nodeVersion="24.16.0",target="darwin-arm64",archiveName="node-v24.16.0-darwin-arm64.tar.gz"
let archiveBytes=Data("SYNTHETIC_PINNED_ARCHIVE".utf8)
let archiveHash=SHA256.hash(data:archiveBytes).map {String(format:"%02x",$0)}.joined()
let top=archiveName.replacingOccurrences(of:".tar.gz",with:"")
var downloads=0,extracts=0,executions=0
final class FixtureFiles {
 let real=FileManager.default
 var failBeforeMove=false,failAfterMove=false,failReceiptWrite=false,failReceiptPublish=false
 func createDirectory(at url:URL,withIntermediateDirectories:Bool,attributes:[FileAttributeKey:Any]?)throws{try real.createDirectory(at:url,withIntermediateDirectories:withIntermediateDirectories,attributes:attributes)}
 func setAttributes(_ attributes:[FileAttributeKey:Any],ofItemAtPath path:String)throws{
  if failReceiptWrite && path.hasSuffix("/runtime-receipt.json") {failReceiptWrite=false;throw fail("synthetic interruption before receipt publication")}
  try real.setAttributes(attributes,ofItemAtPath:path)
 }
 func enumerator(at url:URL,includingPropertiesForKeys keys:[URLResourceKey]?,options:FileManager.DirectoryEnumerationOptions)->FileManager.DirectoryEnumerator?{real.enumerator(at:url,includingPropertiesForKeys:keys,options:options)}
 func contentsOfDirectory(at url:URL,includingPropertiesForKeys keys:[URLResourceKey]?,options:FileManager.DirectoryEnumerationOptions=[])throws->[URL]{try real.contentsOfDirectory(at:url,includingPropertiesForKeys:keys,options:options)}
 func destinationOfSymbolicLink(atPath path:String)throws->String{try real.destinationOfSymbolicLink(atPath:path)}
 func fileExists(atPath path:String)->Bool{real.fileExists(atPath:path)}
 func moveItem(at from:URL,to:URL)throws{
  if failBeforeMove && to.lastPathComponent==top {failBeforeMove=false;throw fail("synthetic interruption before move")}
  try real.moveItem(at:from,to:to)
  if failReceiptPublish && to.lastPathComponent==top+".json" {failReceiptPublish=false;throw fail("synthetic interruption after receipt publication")}
  if failAfterMove && to.lastPathComponent==top {failAfterMove=false;throw fail("synthetic interruption after move")}
 }
 func removeItem(at url:URL)throws{try real.removeItem(at:url)}
}
let files=FixtureFiles()
${helpers}
func seed(_ folder:URL,_ text:String="SYNTHETIC_NODE")throws{
 try FileManager.default.createDirectory(at:folder.appendingPathComponent("bin"),withIntermediateDirectories:true,attributes:[.posixPermissions:0o700])
 try Data(text.utf8).write(to:folder.appendingPathComponent("bin/node"))
 try Data("SYNTHETIC_NPM".utf8).write(to:folder.appendingPathComponent("bin/npm"))
}
final class Download {
 let destination:URL;init(_ url:URL){destination=url}
 func fetch()throws{downloads += 1;try archiveBytes.write(to:destination,options:.withoutOverwriting)}
}
func command(_ executable:String,_ args:[String],directory:URL?=nil)throws->String{
 if executable=="/usr/bin/tar" {
  if args[0]=="-tzf" {return top+"/\n"+top+"/bin/node\n"+top+"/bin/npm\n"}
  guard args[0]=="-xzf",args[2]=="-C",try Data(contentsOf:URL(fileURLWithPath:args[1]))==archiveBytes else {throw fail("synthetic extraction rejected")}
  extracts += 1;try seed(URL(fileURLWithPath:args[3]).appendingPathComponent(top));return ""
 }
 executions += 1
 guard try Data(contentsOf:URL(fileURLWithPath:executable))==Data("SYNTHETIC_NODE".utf8) else {throw fail("unknown executable reached command boundary")}
 return args==["--version"] ? "v"+nodeVersion : target
}
func independentInstallationRoot(in parent:URL,daily:URL,package:URL)throws->URL{throw fail("unexpected trial selection")}
final class Message {var stringValue=""}
final class Fixture {
 let root:URL;let message=Message();var trialRoot:URL?=nil
 var dailyRoot:URL{root};var packageRoot:URL{root}
 var runtime:URL{root.appendingPathComponent("runtimes/"+top+"/bin/node")}
 init(_ root:URL){self.root=root}
 ${declaration('func runtimeReady(')}
}
let root=URL(fileURLWithPath:CommandLine.arguments[1],isDirectory:true),scenario=CommandLine.arguments[2],fixture=Fixture(root)
let parent=root.appendingPathComponent("runtimes"),folder=parent.appendingPathComponent(top),receipt=parent.appendingPathComponent(top+".json")
try privateDirectory(parent)
func savedArchive(_ corrupt:Bool=false)throws->URL{
 let saved=parent.appendingPathComponent("prepare-"+UUID().uuidString);try privateDirectory(saved)
 try (corrupt ? Data("CORRUPT".utf8):archiveBytes).write(to:saved.appendingPathComponent(archiveName))
 return saved
}
func legacy()throws{
 try seed(folder);let value=try JSONSerialization.data(withJSONObject:runtimeFiles(folder),options:[.sortedKeys]);try value.write(to:receipt)
 try FileManager.default.setAttributes([.posixPermissions:0o600],ofItemAtPath:receipt.path)
}
func rejected(_ action:()throws->Void)->Bool{do{try action();return false}catch{return true}}
var result:[String:Bool]=[:]
if scenario=="before-move" || scenario=="after-move" || scenario=="receipt-write" || scenario=="receipt-publish" {
 files.failBeforeMove=scenario=="before-move";files.failAfterMove=scenario=="after-move"
 files.failReceiptWrite=scenario=="receipt-write";files.failReceiptPublish=scenario=="receipt-publish"
 result["initialFailure"]=rejected{_ = try fixture.runtimeReady()}
 if scenario=="receipt-write" {result["noPartialPublishedReceipt"] = !FileManager.default.fileExists(atPath:receipt.path)}
 result["recovered"] = !rejected{_ = try fixture.runtimeReady(allowDownload:false)}
 result["oneDownload"]=downloads==1
 result["completeLayout"]=FileManager.default.fileExists(atPath:folder.path) && FileManager.default.fileExists(atPath:receipt.path)
} else if scenario=="missing-receipt" {
 try legacy();try FileManager.default.removeItem(at:receipt);let saved=try savedArchive()
 result["recovered"] = !rejected{_ = try fixture.runtimeReady(allowDownload:false)}
 result["noDownload"]=downloads==0;result["archiveKept"]=FileManager.default.fileExists(atPath:saved.appendingPathComponent(archiveName).path)
 result["sameBytes"]=(try Data(contentsOf:folder.appendingPathComponent("bin/node")))==Data("SYNTHETIC_NODE".utf8)
} else if scenario=="missing-folder" {
 try legacy();try FileManager.default.moveItem(at:folder,to:parent.appendingPathComponent("retained-original"));_ = try savedArchive()
 result["recovered"] = !rejected{_ = try fixture.runtimeReady(allowDownload:false)}
 result["noDownload"]=downloads==0;result["originalKept"]=FileManager.default.fileExists(atPath:parent.appendingPathComponent("retained-original/bin/node").path)
} else if scenario=="legacy" {
 try legacy();let before=try Data(contentsOf:receipt)
 result["accepted"] = !rejected{_ = try fixture.runtimeReady(allowDownload:false)}
 result["unchanged"]=(try Data(contentsOf:receipt))==before;result["noPreparation"]=downloads==0 && extracts==0
} else if scenario=="absent" {
 result["rejected"]=rejected{_ = try fixture.runtimeReady(allowDownload:false)}
 result["noDownload"]=downloads==0;result["noExecution"]=executions==0
} else if scenario=="unknown-folder" {
 try seed(folder,"UNKNOWN_USER_BYTES")
 result["offlineRejected"]=rejected{_ = try fixture.runtimeReady(allowDownload:false)}
 result["offlineNoDownload"]=downloads==0
 result["onlineRejected"]=rejected{_ = try fixture.runtimeReady()}
 result["noExecution"]=executions==0
 result["userBytesKept"]=(try Data(contentsOf:folder.appendingPathComponent("bin/node")))==Data("UNKNOWN_USER_BYTES".utf8)
} else if scenario=="recovered-official-folder" {
 try seed(folder)
 result["recovered"] = !rejected{_ = try fixture.runtimeReady()}
 result["oneDownload"]=downloads==1
 result["repeatAccepted"] = !rejected{_ = try fixture.runtimeReady(allowDownload:false)}
 result["noRepeatDownload"]=downloads==1
} else if scenario=="tamper" {
 try legacy();try Data("CHANGED_USER_BYTES".utf8).write(to:folder.appendingPathComponent("bin/node"))
 result["rejected"]=rejected{_ = try fixture.runtimeReady()};result["noDownload"]=downloads==0;result["noExecution"]=executions==0
 result["userBytesKept"]=(try Data(contentsOf:folder.appendingPathComponent("bin/node")))==Data("CHANGED_USER_BYTES".utf8)
} else if scenario=="orphan-receipt-tamper" {
 try legacy();try FileManager.default.moveItem(at:folder,to:parent.appendingPathComponent("retained-original"))
 let changed=Data("CHANGED_RECEIPT".utf8);try changed.write(to:receipt);_ = try savedArchive()
 result["rejected"]=rejected{_ = try fixture.runtimeReady(allowDownload:false)}
 result["receiptKept"]=(try Data(contentsOf:receipt))==changed
 result["noFolderPublished"] = !FileManager.default.fileExists(atPath:folder.path)
 result["noDownload"]=downloads==0;result["noExecution"]=executions==0
} else if scenario=="receipt-link" || scenario=="folder-link" || scenario=="archive-link" || scenario=="corrupt-archive" {
 try legacy()
 if scenario=="receipt-link" {let moved=parent.appendingPathComponent("retained-receipt");try FileManager.default.moveItem(at:receipt,to:moved);try FileManager.default.createSymbolicLink(at:receipt,withDestinationURL:moved)}
 if scenario=="folder-link" {let moved=parent.appendingPathComponent("retained-folder");try FileManager.default.moveItem(at:folder,to:moved);try FileManager.default.createSymbolicLink(at:folder,withDestinationURL:moved)}
 if scenario=="archive-link" {try FileManager.default.removeItem(at:receipt);let saved=try savedArchive(),archive=saved.appendingPathComponent(archiveName),moved=parent.appendingPathComponent("retained-archive");try FileManager.default.moveItem(at:archive,to:moved);try FileManager.default.createSymbolicLink(at:archive,withDestinationURL:moved)}
 if scenario=="corrupt-archive" {try FileManager.default.removeItem(at:receipt);_ = try savedArchive(true)}
 result["rejected"]=rejected{_ = try fixture.runtimeReady(allowDownload:false)};result["noDownload"]=downloads==0;result["noExecution"]=executions==0
}
print(String(data:try JSONSerialization.data(withJSONObject:result,options:[.sortedKeys]),encoding:.utf8)!)
`;
  const file=join(root,'check.swift');writeFileSync(file,program);
  const compiled=spawnSync('/usr/bin/swiftc',['-swift-version','5','-module-cache-path',cache,'-o',binary,file],{encoding:'utf8',timeout:60000});
  expect(compiled.error,compiled.stderr).toBeUndefined();expect(compiled.status,compiled.stderr).toBe(0);
 },70000);
 afterAll(()=>{if(root)rmSync(root,{recursive:true,force:true});});
 it.each(['before-move','after-move','receipt-write','receipt-publish','missing-receipt','missing-folder','legacy','absent','unknown-folder','recovered-official-folder','tamper','orphan-receipt-tamper','receipt-link','folder-link','archive-link','corrupt-archive'])('%s preserves boundaries and only recovers exact verified files',scenario=>{
  const data=join(root,scenario);mkdirSync(data,{mode:0o700});
  const result=spawnSync(binary,[data,scenario],{encoding:'utf8',timeout:10000});
  expect(result.error,result.stderr).toBeUndefined();expect(result.status,result.stderr).toBe(0);
  const checked=JSON.parse(result.stdout);expect(Object.keys(checked).length).toBeGreaterThan(0);
  expect(checked).toEqual(Object.fromEntries(Object.keys(checked).map(key=>[key,true])));
 });
});
