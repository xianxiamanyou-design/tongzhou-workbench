// Fixed Windows-only preservation core. This source has not been validated on
// NTFS in C55. The shared dispatcher MUST remain fail-closed on Windows.
// No path-based replacement fallback and no caller-provided SDDL or executable.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;
using Microsoft.Win32.SafeHandles;

public static class TongzhouWindowsFilePreservation {
 const int Limit=8*1024*1024, JsonLimit=16*1024*1024;
 const uint READ=0x80000000,WRITE=0x40000000,DELETE=0x10000,CONTROL=0x20000,SYNC=0x100000;
 const uint ATTR=0x80,TRAVERSE=0x20,SHARE_READ=1,SHARE_WRITE=2,SHARE_DELETE=4;
 const uint OPEN=1,CREATE=2,OPEN_IF=3,DIR=1,NONDIR=0x40,SYNCHRONOUS=0x20,REPARSE=0x200000,WRITE_THROUGH=2;
 const uint ATTRIBUTE_REPARSE=0x400,ATTRIBUTE_READONLY=1,ATTRIBUTE_ENCRYPTED=0x4000;
 const int ERROR_NOT_FOUND=2,ERROR_PATH_NOT_FOUND=3,ERROR_EXISTS=183,ERROR_ALREADY_EXISTS=80,ERROR_SHARING=32;
 const uint SecurityParts=1|2|4; // owner + group + DACL; never claims SACL access.
 static readonly UTF8Encoding Utf8=new UTF8Encoding(false,true);
 static readonly Regex Hex=new Regex("^[0-9a-f]{64}$"),Uuid=new Regex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$");
 sealed class Problem:Exception { public readonly string Code;public readonly int Native;public Problem(string c,int n=0){Code=c;Native=n;} }
 [StructLayout(LayoutKind.Sequential)] struct Unicode {public ushort Length,MaximumLength;public IntPtr Buffer;}
 [StructLayout(LayoutKind.Sequential)] struct ObjectAttributes {public uint Length;public IntPtr RootDirectory,ObjectName;public uint Attributes;public IntPtr SecurityDescriptor,SecurityQualityOfService;}
 [StructLayout(LayoutKind.Sequential)] struct IoStatus {public IntPtr Status,Information;}
 [StructLayout(LayoutKind.Sequential)] struct FileTime {public uint Low,High;}
 [StructLayout(LayoutKind.Sequential)] struct FileInfo {public uint Attributes;public FileTime Creation,Access,Write;public uint Volume,SizeHigh,SizeLow,Links,IndexHigh,IndexLow;}
 // BOOLEAN is one byte. Marshal.OffsetOf determines native pointer alignment.
 [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)] struct RenameInfo {public byte ReplaceIfExists;public IntPtr RootDirectory;public uint FileNameLength;public char FirstCharacter;}
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern SafeFileHandle CreateFileW(string path,uint access,uint share,IntPtr security,uint disposition,uint flags,IntPtr template);
 [DllImport("ntdll.dll")] static extern int NtCreateFile(out IntPtr file,uint access,ref ObjectAttributes attributes,out IoStatus io,IntPtr allocation,uint fileAttributes,uint share,uint disposition,uint options,IntPtr ea,uint eaLength);
 [DllImport("ntdll.dll")] static extern uint RtlNtStatusToDosError(int status);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetFileInformationByHandle(SafeFileHandle file,out FileInfo info);
 [DllImport("ntdll.dll")] static extern int NtSetInformationFile(SafeFileHandle file,out IoStatus io,IntPtr data,uint length,int kind);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool FlushFileBuffers(SafeFileHandle file);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool ReadFile(SafeFileHandle file,byte[] data,uint length,out uint read,IntPtr overlapped);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool WriteFile(SafeFileHandle file,byte[] data,uint length,out uint written,IntPtr overlapped);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetFilePointerEx(SafeFileHandle file,long distance,out long position,uint method);
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool GetVolumeInformationByHandleW(SafeFileHandle file,StringBuilder name,uint nameSize,out uint serial,out uint maximum,out uint flags,StringBuilder filesystem,uint filesystemSize);
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode)] static extern uint GetDriveTypeW(string root);
 [DllImport("advapi32.dll",SetLastError=true)] static extern uint GetSecurityInfo(SafeFileHandle file,uint type,uint parts,out IntPtr owner,out IntPtr group,out IntPtr dacl,out IntPtr sacl,out IntPtr descriptor);
 [DllImport("advapi32.dll")] static extern uint GetSecurityDescriptorLength(IntPtr descriptor);
 [DllImport("advapi32.dll",SetLastError=true)] static extern bool IsValidSecurityDescriptor(IntPtr descriptor);
 [DllImport("advapi32.dll",SetLastError=true)] static extern bool GetSecurityDescriptorControl(IntPtr descriptor,out ushort control,out uint revision);
 [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr memory);

 static JavaScriptSerializer Serializer(){return new JavaScriptSerializer{MaxJsonLength=JsonLimit,RecursionLimit=20};}
 static void Abi(){
  // CLR layout must agree with Win32 headers before even opening a directory.
  int p=IntPtr.Size;if(p!=4&&p!=8)throw new Problem("unsupported-pointer-size");
  if(Marshal.SizeOf(typeof(Unicode))!=(p==8?16:8)||Marshal.OffsetOf(typeof(Unicode),"Buffer").ToInt32()!=(p==8?8:4)||
     Marshal.SizeOf(typeof(ObjectAttributes))!=(p==8?48:24)||Marshal.OffsetOf(typeof(ObjectAttributes),"RootDirectory").ToInt32()!=p||Marshal.OffsetOf(typeof(ObjectAttributes),"SecurityDescriptor").ToInt32()!=p*4||
     Marshal.SizeOf(typeof(IoStatus))!=p*2||Marshal.SizeOf(typeof(FileInfo))!=52||
     Marshal.SizeOf(typeof(RenameInfo))!=(p==8?24:16)||Marshal.OffsetOf(typeof(RenameInfo),"RootDirectory").ToInt32()!=p||Marshal.OffsetOf(typeof(RenameInfo),"FileNameLength").ToInt32()!=p*2||Marshal.OffsetOf(typeof(RenameInfo),"FirstCharacter").ToInt32()!=p*2+4)
   throw new Problem("unsupported-marshal-layout");
 }
 static int JsonStringEnd(string json,int start){
  // JavaScriptSerializer replaces an escaped unpaired surrogate with U+FFFD.
  // Validate the actual JSON code units first, before that lossy conversion can
  // turn a rejected component into a different, valid native file name.
  bool high=false;
  for(int i=start+1;i<json.Length;i++){
   char ch=json[i];
   if(ch=='\"'){if(high)throw new Problem("invalid-json-utf16");return i;}
   if(ch<' ')throw new Problem("invalid-json");
   if(ch=='\\'){
    if(++i>=json.Length)throw new Problem("invalid-json");ch=json[i];
    if(ch=='u'){
     ushort unit;if(i+4>=json.Length||!UInt16.TryParse(json.Substring(i+1,4),NumberStyles.AllowHexSpecifier,CultureInfo.InvariantCulture,out unit))throw new Problem("invalid-json");
     ch=(char)unit;i+=4;
    }else if(ch=='b'||ch=='f'||ch=='n'||ch=='r'||ch=='t')ch=' ';
    else if(ch!='\"'&&ch!='\\'&&ch!='/')throw new Problem("invalid-json");
   }
   if(high){if(!Char.IsLowSurrogate(ch))throw new Problem("invalid-json-utf16");high=false;}
   else if(Char.IsHighSurrogate(ch))high=true;
   else if(Char.IsLowSurrogate(ch))throw new Problem("invalid-json-utf16");
  }
  throw new Problem("invalid-json");
 }
 static void RejectDuplicateKeys(string json){
  var objects=new Stack<HashSet<string>>();
  for(int i=0;i<json.Length;i++){
   char ch=json[i];if(ch=='{'||ch=='['){if(objects.Count>=20)throw new Problem("json-depth-exceeded");objects.Push(ch=='{'?new HashSet<string>(StringComparer.Ordinal):null);continue;}
   if(ch=='}'||ch==']'){if(objects.Count==0)throw new Problem("invalid-json");objects.Pop();continue;}
   // The legacy reader also accepts single-quoted strings and bare member
   // names. Only standard JSON can pass the raw string and duplicate checks.
   if(ch=='\''||ch==':')throw new Problem("invalid-json");
   if(ch!='\"')continue;int start=i;i=JsonStringEnd(json,start);
   int next=i+1;while(next<json.Length&&Char.IsWhiteSpace(json[next]))next++;
   if(next<json.Length&&json[next]==':'){if(objects.Count==0||objects.Peek()==null)throw new Problem("invalid-json");var key=Serializer().Deserialize<string>(json.Substring(start,i-start+1));if(!objects.Peek().Add(key))throw new Problem("duplicate-field");i=next;}
  }
  if(objects.Count!=0)throw new Problem("invalid-json");
 }
 static Dictionary<string,object> Map(object value){var d=value as Dictionary<string,object>;if(d==null)throw new Problem("invalid-object");return d;}
 static void Keys(Dictionary<string,object> d,params string[] keys){if(d.Count!=keys.Length)throw new Problem("unknown-or-missing-field");foreach(string k in keys)if(!d.ContainsKey(k))throw new Problem("unknown-or-missing-field");}
 static string Text(object value,int max){var s=value as string;if(s==null||s.Length>max||s.IndexOf('\0')>=0)throw new Problem("invalid-string");return s;}
 static ulong Decimal(object value,ulong max){string s=Text(value,20);ulong n;if(!Regex.IsMatch(s,"^(0|[1-9][0-9]*)$")||!UInt64.TryParse(s,NumberStyles.None,CultureInfo.InvariantCulture,out n)||n>max)throw new Problem("invalid-identity");return n;}
 static string Digest(byte[] b){using(var h=SHA256.Create())return BitConverter.ToString(h.ComputeHash(b)).Replace("-","").ToLowerInvariant();}
 static string HashOrNull(object value){if(value==null)return null;var s=Text(value,64);if(!Hex.IsMatch(s))throw new Problem("invalid-digest");return s;}
 static bool Trusted(SecurityIdentifier sid,string current){return sid!=null&&(sid.Value==current||sid.Value=="S-1-5-18"||sid.Value=="S-1-5-32-544"||sid.Value=="S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464");}
 static FileInfo Info(SafeFileHandle h){FileInfo v;if(!GetFileInformationByHandle(h,out v))throw new Problem("file-information-failed",Marshal.GetLastWin32Error());return v;}
 static ulong FileId(FileInfo i){return ((ulong)i.IndexHigh<<32)|i.IndexLow;}
 static ulong Size(FileInfo i){return ((ulong)i.SizeHigh<<32)|i.SizeLow;}
 static bool SameFile(FileInfo a,FileInfo b){return a.Volume==b.Volume&&FileId(a)==FileId(b)&&Size(a)==Size(b)&&a.Attributes==b.Attributes&&a.Links==b.Links&&a.Creation.High==b.Creation.High&&a.Creation.Low==b.Creation.Low&&a.Write.High==b.Write.High&&a.Write.Low==b.Write.Low;}
 sealed class Security {
  public RawSecurityDescriptor Raw;public byte[] Bytes;public string Hash;
 }
 static Security SecurityOf(SafeFileHandle h,string user,bool requireUser,bool ancestor){
  IntPtr owner,group,dacl,sacl,p;uint status=GetSecurityInfo(h,1,SecurityParts,out owner,out group,out dacl,out sacl,out p);
  if(status!=0)throw new Problem("acl-read-failed",unchecked((int)status));
  try{
   uint length=GetSecurityDescriptorLength(p);if(length==0||length>65536)throw new Problem("acl-size-unsupported");var bytes=new byte[length];Marshal.Copy(p,bytes,0,(int)length);
   var raw=new RawSecurityDescriptor(bytes,0);
   if(raw.Owner==null||raw.Group==null||raw.DiscretionaryAcl==null||(requireUser?raw.Owner.Value!=user:!Trusted(raw.Owner,user)))throw new Problem("owner-or-null-dacl-rejected");
   foreach(GenericAce item in raw.DiscretionaryAcl){
    var ace=item as CommonAce;if(ace==null||ace.IsCallback||(ace.AceQualifier!=AceQualifier.AccessAllowed&&ace.AceQualifier!=AceQualifier.AccessDenied))throw new Problem("acl-form-unsupported");
    if((ace.AceFlags&AceFlags.InheritOnly)!=0||ace.AceQualifier!=AceQualifier.AccessAllowed)continue;
    uint writes=ancestor?0x500D0040U:0x500D0116U;
    if(((uint)ace.AccessMask&writes)!=0&&!Trusted(ace.SecurityIdentifier,user))throw new Problem("acl-untrusted-write");
   }
   string sddl=raw.GetSddlForm(AccessControlSections.Owner|AccessControlSections.Group|AccessControlSections.Access);
   return new Security{Raw=raw,Bytes=bytes,Hash=Digest(Utf8.GetBytes(sddl))};
  }finally{if(p!=IntPtr.Zero)LocalFree(p);}
 }
 static Security PrivateSecurity(string user,Security parent){
  var raw=new RawSecurityDescriptor("O:"+user+"G:"+parent.Raw.Group.Value+"D:P(A;;FA;;;"+user+")(A;;FA;;;SY)(A;;FA;;;BA)");var bytes=new byte[raw.BinaryLength];raw.GetBinaryForm(bytes,0);
  return new Security{Raw=raw,Bytes=bytes,Hash=Digest(Utf8.GetBytes(raw.GetSddlForm(AccessControlSections.Owner|AccessControlSections.Group|AccessControlSections.Access)))};
 }
 static Security BucketSecurity(string user,Security parent){
  var raw=PrivateSecurity(user,parent).Raw;
  // Moving an unprotected source into a directory with different inheritable
  // ACEs can recompute its inherited DACL. Keep this directory itself private,
  // but give files the same inheritance template as their original parent.
  // These ACEs are inherit-only; none grants access to the bucket itself.
  // The template is read from the already verified parent, never the request.
  foreach(GenericAce item in parent.Raw.DiscretionaryAcl){
   var ace=item as CommonAce;if(ace==null||ace.IsCallback)throw new Problem("acl-form-unsupported");
   if((ace.AceFlags&AceFlags.ObjectInherit)==0)continue;
   var flags=(ace.AceFlags&~AceFlags.Inherited)|AceFlags.InheritOnly;
   raw.DiscretionaryAcl.InsertAce(raw.DiscretionaryAcl.Count,new CommonAce(flags,ace.AceQualifier,ace.AccessMask,ace.SecurityIdentifier,false,null));
  }
  var bytes=new byte[raw.BinaryLength];raw.GetBinaryForm(bytes,0);
  return new Security{Raw=raw,Bytes=bytes,Hash=Digest(Utf8.GetBytes(raw.GetSddlForm(AccessControlSections.Owner|AccessControlSections.Group|AccessControlSections.Access)))};
 }
 static SafeFileHandle Relative(SafeFileHandle parent,string name,uint access,uint share,uint disposition,bool directory,Security security,bool missingAllowed){
  IntPtr chars=IntPtr.Zero,unicode=IntPtr.Zero,sd=IntPtr.Zero;
  try{
   byte[] encoded=Encoding.Unicode.GetBytes(name);if(encoded.Length==0||encoded.Length>480)throw new Problem("invalid-component");
   chars=Marshal.StringToHGlobalUni(name);var u=new Unicode{Length=(ushort)encoded.Length,MaximumLength=(ushort)encoded.Length,Buffer=chars};unicode=Marshal.AllocHGlobal(Marshal.SizeOf(typeof(Unicode)));Marshal.StructureToPtr(u,unicode,false);
   if(security!=null){sd=Marshal.AllocHGlobal(security.Bytes.Length);Marshal.Copy(security.Bytes,0,sd,security.Bytes.Length);ushort control;uint revision;
    // Managed GetBinaryForm/GetSecurityInfo bytes are self-relative: internal
    // offsets stay within this allocation, not pointers supplied by a client.
    if(!IsValidSecurityDescriptor(sd)||!GetSecurityDescriptorControl(sd,out control,out revision)||revision!=1||(control&0x8004)!=0x8004)throw new Problem("invalid-self-relative-security-descriptor");
   }
   var oa=new ObjectAttributes{Length=(uint)Marshal.SizeOf(typeof(ObjectAttributes)),RootDirectory=parent.DangerousGetHandle(),ObjectName=unicode,Attributes=0x40,SecurityDescriptor=sd};IoStatus io;IntPtr handle;
   uint options=(directory?DIR:NONDIR)|REPARSE|SYNCHRONOUS|(disposition==CREATE?WRITE_THROUGH:0);
   int status=NtCreateFile(out handle,access,ref oa,out io,IntPtr.Zero,directory?0x10U:0x80U,share,disposition,options,IntPtr.Zero,0);
   if(status<0){int code=unchecked((int)RtlNtStatusToDosError(status));if(missingAllowed&&(code==ERROR_NOT_FOUND||code==ERROR_PATH_NOT_FOUND))return null;throw new Problem("relative-open-failed",code);}
   return new SafeFileHandle(handle,true);
  }finally{if(chars!=IntPtr.Zero)Marshal.FreeHGlobal(chars);if(unicode!=IntPtr.Zero)Marshal.FreeHGlobal(unicode);if(sd!=IntPtr.Zero)Marshal.FreeHGlobal(sd);}
 }
 static void Component(string value){if(value.Length==0||value.Length>240||value=="."||value==".."||Regex.IsMatch(value,"[\\\\/:*?\"<>|\x00-\x1f\x7f]")||value.EndsWith(".")||value.EndsWith(" ")||Regex.IsMatch(value,"^(CON|NUL|PRN|AUX|COM[1-9]|LPT[1-9])(?:\\.|$)",RegexOptions.IgnoreCase))throw new Problem("invalid-component");
  // StringToHGlobalUni preserves raw UTF-16 while Encoding.Unicode would
  // replace an unpaired surrogate. Never open one name and publish another.
  for(int i=0;i<value.Length;i++){if(Char.IsHighSurrogate(value[i])){if(i+1>=value.Length||!Char.IsLowSurrogate(value[i+1]))throw new Problem("invalid-component-utf16");i++;}else if(Char.IsLowSurrogate(value[i]))throw new Problem("invalid-component-utf16");}
 }
 sealed class Context:IDisposable {
  public string User,Leaf,Operation,Phase="validate",ExpectedHash,ExpectedAcl,Policy,RecoveryOperation,ExpectedAfterHash;public byte[] Draft;
  public bool Inspect,Verify,Snapshot,Recover,Preallocated,SourcePreopened,Artifacts,CaptureAttempted,Captured,Published,Restored;
  public readonly List<SafeFileHandle> Handles=new List<SafeFileHandle>();
  public SafeFileHandle Parent,Bucket,Source,DraftHandle,Active;public FileInfo ParentInfo;public Security ParentSecurity,SourceSecurity,Desired,RecoveryDesired;
  public Dictionary<string,object> CapturedMetadata,DraftMetadata;
  public string BucketName {get{return ".tongzhou-preserve-"+Operation;}}
  public void Dispose(){for(int i=Handles.Count-1;i>=0;i--)Handles[i].Dispose();}
  public SafeFileHandle Hold(SafeFileHandle h){if(h!=null)Handles.Add(h);return h;}
 }
 static Context Request(string json){
  if(json==null||Utf8.GetByteCount(json)>JsonLimit)throw new Problem("request-too-large");RejectDuplicateKeys(json);var d=Map(Serializer().DeserializeObject(json));string action=Text(d.ContainsKey("action")?d["action"]:null,16);
  if(action=="snapshot")Keys(d,"schemaVersion","action","parentPath","expectedParent","basename");
  else if(action=="inspect"||action=="verify")Keys(d,"schemaVersion","action","parentPath","expectedParent","basename","operationId");
  else if(action=="preserve")Keys(d,"schemaVersion","action","parentPath","expectedParent","basename","operationId","expectedSha256","expectedAclSha256","desiredAclPolicy","draft");
  else if(action=="recover")Keys(d,"schemaVersion","action","parentPath","expectedParent","basename","operationId","recoveryOperationId","expectedBeforeSha256","expectedBeforeAclSha256","expectedAfterSha256");
  else throw new Problem("unsupported-action");
  if(!(d["schemaVersion"] is int)||(int)d["schemaVersion"]!=1)throw new Problem("unsupported-schema");
  var c=new Context{User=WindowsIdentity.GetCurrent().User.Value,Leaf=Text(d["basename"],240),Snapshot=action=="snapshot",Inspect=action=="inspect",Verify=action=="verify",Recover=action=="recover"};
  try{
   Component(c.Leaf);if(c.Leaf.StartsWith(".tongzhou-preserve-",StringComparison.OrdinalIgnoreCase))throw new Problem("reserved-basename");
   if(!c.Snapshot){c.Operation=Text(d["operationId"],36);if(!Uuid.IsMatch(c.Operation))throw new Problem("invalid-operation-id");}
   if(c.Recover){
    c.RecoveryOperation=Text(d["recoveryOperationId"],36);if(!Uuid.IsMatch(c.RecoveryOperation)||c.RecoveryOperation==c.Operation)throw new Problem("invalid-recovery-id");
    c.ExpectedHash=HashOrNull(d["expectedBeforeSha256"]);c.ExpectedAcl=HashOrNull(d["expectedBeforeAclSha256"]);c.ExpectedAfterHash=HashOrNull(d["expectedAfterSha256"]);
    if((c.ExpectedHash==null)!=(c.ExpectedAcl==null))throw new Problem("recovery-acl-goal-mismatch");
    c.Policy=c.ExpectedHash==null?"private-current-user":"preserve-source";
   }
   if(action=="preserve"){
    c.ExpectedHash=HashOrNull(d["expectedSha256"]);c.ExpectedAcl=HashOrNull(d["expectedAclSha256"]);c.Policy=Text(d["desiredAclPolicy"],32);
    if((c.ExpectedHash==null)!=(c.ExpectedAcl==null)||c.Policy!=(c.ExpectedHash==null?"private-current-user":"preserve-source"))throw new Problem("acl-policy-mismatch");
    if(d["draft"]!=null){var draft=Map(d["draft"]);Keys(draft,"base64","sha256","bytes");string b64=Text(draft["base64"],Limit*2);string sha=HashOrNull(draft["sha256"]);if(sha==null||!(draft["bytes"] is int)||(int)draft["bytes"]<0||(int)draft["bytes"]>Limit||!Regex.IsMatch(b64,"^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$"))throw new Problem("invalid-draft");c.Draft=Convert.FromBase64String(b64);if(c.Draft.Length!=(int)draft["bytes"]||Digest(c.Draft)!=sha)throw new Problem("draft-digest-mismatch");}
   }
   string path=Text(d["parentPath"],240);if(!Regex.IsMatch(path,"^[A-Za-z]:\\\\")||path.Length<=3||path.EndsWith("\\"))throw new Problem("local-parent-path-required");string[] parts=path.Substring(3).Split('\\');foreach(string part in parts)Component(part);
   var expected=Map(d["expectedParent"]);Keys(expected,"dev","ino");ulong dev=Decimal(expected["dev"],UInt32.MaxValue),ino=Decimal(expected["ino"],UInt64.MaxValue);if(ino==0)throw new Problem("invalid-parent-identity");
   string drive=path.Substring(0,3);if(GetDriveTypeW(drive)!=3)throw new Problem("local-fixed-volume-required");
   var root=c.Hold(CreateFileW("\\\\?\\"+drive,TRAVERSE|ATTR|CONTROL|SYNC,SHARE_READ|SHARE_WRITE,IntPtr.Zero,3,0x02000000|0x00200000,IntPtr.Zero));if(root.IsInvalid)throw new Problem("volume-root-open-failed",Marshal.GetLastWin32Error());
   uint serial,maximum,flags;var fs=new StringBuilder(32);if(!GetVolumeInformationByHandleW(root,null,0,out serial,out maximum,out flags,fs,(uint)fs.Capacity)||fs.ToString()!="NTFS")throw new Problem("ntfs-required");
   SecurityOf(root,c.User,false,true);SafeFileHandle at=root;
   for(int i=0;i<parts.Length;i++){at=c.Hold(Relative(at,parts[i],TRAVERSE|ATTR|CONTROL|SYNC,SHARE_READ|SHARE_WRITE,OPEN,true,null,false));FileInfo info=Info(at);if((info.Attributes&ATTRIBUTE_REPARSE)!=0)throw new Problem("reparse-directory-rejected");if(info.Volume!=Info(root).Volume)throw new Problem("volume-changed");SecurityOf(at,c.User,i==parts.Length-1,i!=parts.Length-1);}
   c.Parent=at;c.ParentInfo=Info(at);c.ParentSecurity=SecurityOf(at,c.User,true,false);if(c.ParentInfo.Volume!=(uint)dev||FileId(c.ParentInfo)!=ino)throw new Problem("parent-identity-mismatch");return c;
  }catch{c.Dispose();throw;}
 }
 static Dictionary<string,object> Metadata(SafeFileHandle h,string user,bool includeHash){
  var before=Info(h);if((before.Attributes&0x10)!=0||(before.Attributes&ATTRIBUTE_REPARSE)!=0||before.Links!=1||Size(before)>Limit)throw new Problem("unsafe-file");var sd=SecurityOf(h,user,true,false);string sha=null;
  if(includeHash){using(var hash=SHA256.Create()){long pos;if(!SetFilePointerEx(h,0,out pos,0))throw new Problem("seek-failed",Marshal.GetLastWin32Error());byte[] buffer=new byte[65536];uint n;ulong bytes=0;for(;;){if(!ReadFile(h,buffer,(uint)buffer.Length,out n,IntPtr.Zero))throw new Problem("read-failed",Marshal.GetLastWin32Error());if(n==0)break;bytes+=n;if(bytes>Limit)throw new Problem("file-too-large");hash.TransformBlock(buffer,0,(int)n,null,0);}hash.TransformFinalBlock(new byte[0],0,0);sha=BitConverter.ToString(hash.Hash).Replace("-","").ToLowerInvariant();if(bytes!=Size(before))throw new Problem("file-size-changed");}}
  if(!SameFile(before,Info(h))||sd.Hash!=SecurityOf(h,user,true,false).Hash)throw new Problem("file-or-acl-changed");
  return new Dictionary<string,object>{{"dev",before.Volume.ToString(CultureInfo.InvariantCulture)},{"ino",FileId(before).ToString(CultureInfo.InvariantCulture)},{"bytes",(long)Size(before)},{"sha256",sha},{"aclSha256",sd.Hash},{"ownerSid",sd.Raw.Owner.Value},{"groupSid",sd.Raw.Group.Value},{"readOnly",(before.Attributes&ATTRIBUTE_READONLY)!=0},{"encrypted",(before.Attributes&ATTRIBUTE_ENCRYPTED)!=0}};
 }
 static void WriteBytes(SafeFileHandle h,byte[] bytes){int offset=0;while(offset<bytes.Length){int count=Math.Min(65536,bytes.Length-offset);var chunk=new byte[count];Buffer.BlockCopy(bytes,offset,chunk,0,count);uint n;if(!WriteFile(h,chunk,(uint)count,out n,IntPtr.Zero)||n==0)throw new Problem("write-failed",Marshal.GetLastWin32Error());offset+=(int)n;}if(!FlushFileBuffers(h))throw new Problem("file-flush-failed",Marshal.GetLastWin32Error());}
 static int Rename(SafeFileHandle source,SafeFileHandle destination,string leaf){
  Component(leaf);byte[] name=Encoding.Unicode.GetBytes(leaf);int at=Marshal.OffsetOf(typeof(RenameInfo),"FirstCharacter").ToInt32();
  // offset+2 is only 22 bytes on x64 (14 on x86), below sizeof the
  // FILE_RENAME_INFO structure for a one-character name. Include the complete
  // native structure plus variable UTF-16 bytes, leaving zero terminator space.
  int size=checked(Marshal.SizeOf(typeof(RenameInfo))+name.Length);IntPtr p=Marshal.AllocHGlobal(size);
  bool held=false;
  try{
   destination.DangerousAddRef(ref held);
   for(int i=0;i<size;i++)Marshal.WriteByte(p,i,0);Marshal.WriteByte(p,0,0);
   Marshal.WriteIntPtr(p,Marshal.OffsetOf(typeof(RenameInfo),"RootDirectory").ToInt32(),destination.DangerousGetHandle());
   Marshal.WriteInt32(p,Marshal.OffsetOf(typeof(RenameInfo),"FileNameLength").ToInt32(),name.Length);Marshal.Copy(name,0,IntPtr.Add(p,at),name.Length);
   // The Win32 wrapper can expand a relative leaf against the process cwd
   // before forwarding RootDirectory (observed ERROR_INVALID_PARAMETER).
   // Native FileRenameInformation keeps resolution at the verified handle;
   // ReplaceIfExists remains FALSE. Never fall back to an absolute pathname.
   IoStatus io;int status=NtSetInformationFile(source,out io,p,(uint)size,10);
   if(status<0)return unchecked((int)RtlNtStatusToDosError(status));
   // Relative opens are synchronous. Pending/informational completion is
   // nevertheless unproven, never a successful publication or a retry.
   if(status!=0)return 997;
   int completion=unchecked((int)io.Status.ToInt64());
   return completion==0?0:completion<0?unchecked((int)RtlNtStatusToDosError(completion)):997;
  }finally{if(held)destination.DangerousRelease();Marshal.FreeHGlobal(p);}
 }
 static Dictionary<string,object> Result(Context c,string state,string code,int native=0){return new Dictionary<string,object>{{"format","tongzhou-windows-preserved-file"},{"schemaVersion",1},{"state",state},{"code",code},{"nativeErrorCode",native},{"phase",c==null?"validate":c.Phase},{"operationId",c==null?null:c.Operation},{"basename",c==null?null:c.Leaf},{"recoveryDirectory",c==null||c.Operation==null?null:c.BucketName},{"parent",c==null?null:new Dictionary<string,object>{{"dev",c.ParentInfo.Volume.ToString(CultureInfo.InvariantCulture)},{"ino",FileId(c.ParentInfo).ToString(CultureInfo.InvariantCulture)}}},{"privateArtifactsCreated",c!=null&&c.Artifacts},{"originalMutationAttempted",c!=null&&c.CaptureAttempted},{"captured",c!=null&&c.Captured},{"published",c!=null&&c.Published},{"restored",c!=null&&c.Restored},{"capturedIdentity",c==null?null:c.CapturedMetadata},{"draftIdentity",c==null?null:c.DraftMetadata},{"expectedSha256",c==null?null:c.ExpectedHash},{"expectedAclSha256",c==null?null:c.ExpectedAcl},{"desiredAclPolicy",c==null?null:c.Policy},{"dispatchValidated",false},{"durability","file-flushed-directory-durability-unverified"}};}
 static void CheckMetadata(object value){
  if(value==null)return;var d=Map(value);Keys(d,"dev","ino","bytes","sha256","aclSha256","ownerSid","groupSid","readOnly","encrypted");
  Decimal(d["dev"],UInt32.MaxValue);Decimal(d["ino"],UInt64.MaxValue);
  if(!(d["bytes"] is int)||(int)d["bytes"]<0||(int)d["bytes"]>Limit||HashOrNull(d["sha256"])==null||HashOrNull(d["aclSha256"])==null||!(d["readOnly"] is bool)||!(d["encrypted"] is bool))throw new Problem("checkpoint-metadata-invalid");
  new SecurityIdentifier(Text(d["ownerSid"],184));new SecurityIdentifier(Text(d["groupSid"],184));
 }
 static void CheckReceipt(Context c,Dictionary<string,object> d){
  // Never echo unvalidated private JSON under the label "metadata".
  Keys(d,"format","schemaVersion","state","code","nativeErrorCode","phase","operationId","basename","recoveryDirectory","parent","privateArtifactsCreated","originalMutationAttempted","captured","published","restored","capturedIdentity","draftIdentity","expectedSha256","expectedAclSha256","desiredAclPolicy","dispatchValidated","durability");
  if((string)d["format"]!="tongzhou-windows-preserved-file"||!(d["schemaVersion"] is int)||(int)d["schemaVersion"]!=1||(string)d["operationId"]!=c.Operation||(string)d["basename"]!=c.Leaf||(string)d["recoveryDirectory"]!=c.BucketName||
   !Regex.IsMatch(Text(d["state"],16),"^(prepared|captured|applied|conflict)$")||!Regex.IsMatch(Text(d["phase"],16),"^(prepare|capture|complete|conflict)$")||!Regex.IsMatch(Text(d["code"],80),"^[a-z-]{1,80}$")||
   !(d["nativeErrorCode"] is int)||(int)d["nativeErrorCode"]!=0||!(d["dispatchValidated"] is bool)||(bool)d["dispatchValidated"]||(string)d["durability"]!="file-flushed-directory-durability-unverified")throw new Problem("checkpoint-identity-mismatch");
  var p=Map(d["parent"]);Keys(p,"dev","ino");if((string)p["dev"]!=c.ParentInfo.Volume.ToString(CultureInfo.InvariantCulture)||(string)p["ino"]!=FileId(c.ParentInfo).ToString(CultureInfo.InvariantCulture))throw new Problem("checkpoint-parent-mismatch");
  foreach(string k in new[]{"privateArtifactsCreated","originalMutationAttempted","captured","published","restored"})if(!(d[k] is bool))throw new Problem("checkpoint-flags-invalid");
  HashOrNull(d["expectedSha256"]);HashOrNull(d["expectedAclSha256"]);if(!Regex.IsMatch(Text(d["desiredAclPolicy"],32),"^(preserve-source|private-current-user|restore-captured)$"))throw new Problem("checkpoint-policy-invalid");
  CheckMetadata(d["capturedIdentity"]);CheckMetadata(d["draftIdentity"]);
 }
 static void Checkpoint(Context c,string name,Dictionary<string,object> value){using(var h=Relative(c.Bucket,name,WRITE|CONTROL|SYNC,SHARE_READ,CREATE,false,PrivateSecurity(c.User,c.ParentSecurity),false))WriteBytes(h,Utf8.GetBytes(Serializer().Serialize(value)));}
 static Dictionary<string,object> Conflict(Context c,string reason){c.Phase="conflict";if(c.Captured){int error=Rename(c.Source,c.Parent,c.Leaf);if(error==0)c.Restored=true;else if(error!=ERROR_EXISTS&&error!=ERROR_ALREADY_EXISTS)throw new Problem("restore-unproven",error);}var answer=Result(c,"conflict",reason);Checkpoint(c,"conflict.json",answer);return answer;}
 static Dictionary<string,object> Preserve(Context c){
  if(!c.SourcePreopened)c.Source=c.Hold(Relative(c.Parent,c.Leaf,READ|DELETE|CONTROL|SYNC,SHARE_READ,OPEN,false,null,true));
  if(c.Source!=null){var info=Info(c.Source);if((info.Attributes&ATTRIBUTE_READONLY)!=0)throw new Problem("readonly-file-rejected");
   // An ordinary draft does not preserve EFS encryption. Refuse before even
   // preparing a directory; never silently replace ciphertext with plaintext.
   if((info.Attributes&ATTRIBUTE_ENCRYPTED)!=0)throw new Problem("encrypted-file-unsupported");
   if((info.Attributes&ATTRIBUTE_REPARSE)!=0||info.Links!=1||Size(info)>Limit)throw new Problem("unsafe-source");c.SourceSecurity=SecurityOf(c.Source,c.User,true,false);if(c.ExpectedAcl!=null&&c.SourceSecurity.Hash!=c.ExpectedAcl)throw new Problem("source-acl-conflict");}
  c.Desired=c.RecoveryDesired??(c.Policy=="preserve-source"?c.SourceSecurity:PrivateSecurity(c.User,c.ParentSecurity));if(c.Desired==null)throw new Problem("expected-source-missing");
  c.Phase="prepare";
  // Only Recover constructs a preallocated child, after binding both journals.
  // Request never accepts either this flag or a security descriptor.
  if(!c.Preallocated){
   c.Bucket=c.Hold(Relative(c.Parent,c.BucketName,TRAVERSE|ATTR|CONTROL|SYNC,SHARE_READ|SHARE_WRITE,CREATE,true,BucketSecurity(c.User,c.ParentSecurity),false));c.Artifacts=true;
   c.Active=c.Hold(Relative(c.Bucket,"active.lock",READ|WRITE|CONTROL|SYNC,0,CREATE,false,PrivateSecurity(c.User,c.ParentSecurity),false));WriteBytes(c.Active,Utf8.GetBytes(c.Operation));
  }
  SecurityOf(c.Bucket,c.User,true,false);
  if(c.Draft!=null){c.DraftHandle=c.Hold(Relative(c.Bucket,"draft",READ|WRITE|DELETE|CONTROL|SYNC,SHARE_READ,CREATE,false,c.Desired,false));WriteBytes(c.DraftHandle,c.Draft);c.DraftMetadata=Metadata(c.DraftHandle,c.User,true);if((string)c.DraftMetadata["aclSha256"]!=c.Desired.Hash)throw new Problem("draft-acl-not-preserved");}
  Checkpoint(c,"prepared.json",Result(c,"prepared","draft-file-flushed"));
  c.Phase="capture";
  if(c.Source!=null){c.CaptureAttempted=true;int error=Rename(c.Source,c.Bucket,"captured");if(error!=0)throw new Problem("capture-unproven",error);c.Captured=true;c.CapturedMetadata=Metadata(c.Source,c.User,true);}
  Checkpoint(c,"captured.json",Result(c,"captured","actual-source-captured"));
  if(c.ExpectedHash==null?c.Captured:(!c.Captured||(string)c.CapturedMetadata["sha256"]!=c.ExpectedHash||(string)c.CapturedMetadata["aclSha256"]!=c.ExpectedAcl))return Conflict(c,"expected-source-conflict");
  c.Phase="publish";
  if(c.DraftHandle!=null){if((string)Metadata(c.DraftHandle,c.User,true)["aclSha256"]!=c.Desired.Hash)throw new Problem("draft-acl-changed");c.CaptureAttempted=true;int error=Rename(c.DraftHandle,c.Parent,c.Leaf);if(error==ERROR_EXISTS||error==ERROR_ALREADY_EXISTS)return Conflict(c,"new-occupant-retained");if(error!=0)throw new Problem("publish-unproven",error);c.Published=true;if(!FlushFileBuffers(c.DraftHandle))throw new Problem("published-file-flush-failed",Marshal.GetLastWin32Error());}
  using(var target=Relative(c.Parent,c.Leaf,READ|CONTROL|SYNC,SHARE_READ|SHARE_WRITE|SHARE_DELETE,OPEN,false,null,true)){
   if(c.DraftHandle==null){if(target!=null)return Conflict(c,"new-occupant-retained");}
   else{if(target==null)throw new Problem("published-target-missing");var actual=Metadata(target,c.User,true);if((string)actual["ino"]!=(string)c.DraftMetadata["ino"]||(string)actual["dev"]!=(string)c.DraftMetadata["dev"]||(string)actual["sha256"]!=(string)c.DraftMetadata["sha256"]||(string)actual["aclSha256"]!=c.Desired.Hash)throw new Problem("published-target-changed");}
  }
  c.Phase="complete";var result=Result(c,"applied",c.Published?"published":"deleted");Checkpoint(c,"complete.json",result);return result;
 }
 static object Observe(Context c,SafeFileHandle parent,string name){using(var h=Relative(parent,name,READ|CONTROL|SYNC,SHARE_READ|SHARE_WRITE|SHARE_DELETE,OPEN,false,null,true)){if(h==null)return null;return Metadata(h,c.User,true);}}
 static object Snapshot(Context c){return new Dictionary<string,object>{{"format","tongzhou-windows-preservation-snapshot"},{"schemaVersion",1},{"parent",new Dictionary<string,object>{{"dev",c.ParentInfo.Volume.ToString(CultureInfo.InvariantCulture)},{"ino",FileId(c.ParentInfo).ToString(CultureInfo.InvariantCulture)}}},{"basename",c.Leaf},{"source",Observe(c,c.Parent,c.Leaf)},{"dispatchValidated",false}};}
 static Dictionary<string,object> ReadCheckpoint(Context c,string name){using(var h=Relative(c.Bucket,name,READ|CONTROL|SYNC,SHARE_READ|SHARE_WRITE|SHARE_DELETE,OPEN,false,null,true)){if(h==null)return null;var info=Info(h);if(Size(info)>32768||(info.Attributes&ATTRIBUTE_REPARSE)!=0||info.Links!=1)throw new Problem("unsafe-checkpoint");SecurityOf(h,c.User,true,false);using(var stream=new FileStream(new SafeFileHandle(h.DangerousGetHandle(),false),FileAccess.Read)){var b=new byte[(int)Size(info)];int at=0,n;while(at<b.Length&&(n=stream.Read(b,at,b.Length-at))>0)at+=n;if(at!=b.Length||!SameFile(info,Info(h)))throw new Problem("checkpoint-changed");string json=Utf8.GetString(b);RejectDuplicateKeys(json);var d=Map(Serializer().DeserializeObject(json));CheckReceipt(c,d);return d;}}}
 static object Inspect(Context c){
  c.Bucket=c.Hold(Relative(c.Parent,c.BucketName,TRAVERSE|ATTR|CONTROL|SYNC,SHARE_READ|SHARE_WRITE,OPEN,true,null,true));if(c.Bucket==null)return new Dictionary<string,object>{{"format","tongzhou-windows-preservation-inspection"},{"schemaVersion",1},{"state","absent"},{"operationId",c.Operation},{"terminal",false},{"active",false},{"dispatchValidated",false}};
  SecurityOf(c.Bucket,c.User,true,false);if((Info(c.Bucket).Attributes&ATTRIBUTE_REPARSE)!=0)throw new Problem("reparse-recovery-rejected");bool active=false;try{using(var h=Relative(c.Bucket,"active.lock",READ|CONTROL|SYNC,SHARE_READ|SHARE_WRITE|SHARE_DELETE,OPEN,false,null,true)){} }catch(Problem e){if(e.Native!=ERROR_SHARING)throw;active=true;}
  Dictionary<string,object> prepared=ReadCheckpoint(c,"prepared.json"),captured=ReadCheckpoint(c,"captured.json"),complete=ReadCheckpoint(c,"complete.json"),conflict=ReadCheckpoint(c,"conflict.json");if(complete!=null&&conflict!=null)throw new Problem("multiple-terminal-checkpoints");var terminal=complete??conflict;
  // Inspection deliberately returns metadata, not any original/draft body.
  // This first core only reports observations. It does not mint recovery or
  // terminal authority from a checkpoint whose complete graph is not verified.
  return new Dictionary<string,object>{{"format","tongzhou-windows-preservation-inspection"},{"schemaVersion",1},{"state",active?"active":"unverified-observed"},{"operationId",c.Operation},{"terminal",false},{"terminalCheckpointPresent",terminal!=null},{"active",active},{"prepared",prepared},{"captured",captured},{"receipt",terminal},{"capturedFile",Observe(c,c.Bucket,"captured")},{"draftFile",Observe(c,c.Bucket,"draft")},{"targetFile",Observe(c,c.Parent,c.Leaf)},{"dispatchValidated",false}};
 }
 // Recovery is a separate, explicitly identified transaction. Never replay the
 // source, consume its captured original, or reverse a half-finished recovery.
 static readonly string[] PhaseNames={"prepared.json","captured.json","complete.json","conflict.json"};
 sealed class Graph {
  public readonly Dictionary<string,object> Hashes=new Dictionary<string,object>();
  public readonly Dictionary<string,Dictionary<string,object>> Phases=new Dictionary<string,Dictionary<string,object>>();
  public Dictionary<string,object> First,Capture,Terminal;
 }
 static Dictionary<string,object> ReadPrivateJson(Context c,SafeFileHandle directory,string name,out string digest){
  digest=null;
  using(var h=Relative(directory,name,READ|CONTROL|SYNC,SHARE_READ,OPEN,false,null,true)){
   if(h==null)return null;var before=Info(h);if(Size(before)>32768||before.Links!=1||(before.Attributes&ATTRIBUTE_REPARSE)!=0)throw new Problem("unsafe-recovery-record");
   SecurityOf(h,c.User,true,false);byte[] b=ReadContent(h,32768);if(!SameFile(before,Info(h)))throw new Problem("recovery-record-changed");
   string json=Utf8.GetString(b);RejectDuplicateKeys(json);var d=Map(Serializer().DeserializeObject(json));digest=Digest(b);return d;
  }
 }
 static byte[] ReadContent(SafeFileHandle h,int maximum){
  var before=Info(h);if(Size(before)>(ulong)maximum)throw new Problem("recovery-file-too-large");long position;
  if(!SetFilePointerEx(h,0,out position,0))throw new Problem("seek-failed",Marshal.GetLastWin32Error());
  var bytes=new byte[(int)Size(before)];int at=0;
  while(at<bytes.Length){var part=new byte[Math.Min(65536,bytes.Length-at)];uint n;if(!ReadFile(h,part,(uint)part.Length,out n,IntPtr.Zero)||n==0)throw new Problem("recovery-short-read",Marshal.GetLastWin32Error());Buffer.BlockCopy(part,0,bytes,at,(int)n);at+=(int)n;}
  byte[] extra=new byte[1];uint more;if(!ReadFile(h,extra,1,out more,IntPtr.Zero)||more!=0||!SameFile(before,Info(h)))throw new Problem("recovery-file-changed");return bytes;
 }
 static bool SameMetadata(object left,object right){
  if(left==null||right==null)return left==null&&right==null;var a=Map(left);var b=Map(right);
  foreach(string key in new[]{"dev","ino","bytes","sha256","aclSha256","ownerSid","groupSid","readOnly","encrypted"})
   if(Convert.ToString(a[key],CultureInfo.InvariantCulture)!=Convert.ToString(b[key],CultureInfo.InvariantCulture))return false;
  return true;
 }
 static string MetadataHash(object value){return value==null?null:(string)Map(value)["sha256"];}
 static string MetadataAcl(object value){return value==null?null:(string)Map(value)["aclSha256"];}
 static Graph ReadGraph(Context c){
  var g=new Graph();
  foreach(string name in PhaseNames){string hash;var value=ReadPrivateJson(c,c.Bucket,name,out hash);g.Hashes[name]=hash;if(value==null)continue;CheckReceipt(c,value);g.Phases.Add(name,value);}
  g.Phases.TryGetValue("prepared.json",out g.First);g.Phases.TryGetValue("captured.json",out g.Capture);
  Dictionary<string,object> complete,conflict;g.Phases.TryGetValue("complete.json",out complete);g.Phases.TryGetValue("conflict.json",out conflict);
  if(complete!=null&&conflict!=null)throw new Problem("multiple-terminal-checkpoints");g.Terminal=complete??conflict;
  if(g.First==null){if(g.Phases.Count!=0)throw new Problem("recovery-graph-missing-prepared");return g;}
  foreach(var pair in g.Phases){
   var v=pair.Value;string name=pair.Key,state=name=="prepared.json"?"prepared":name=="captured.json"?"captured":name=="complete.json"?"applied":"conflict";
   string phase=name=="prepared.json"?"prepare":name=="captured.json"?"capture":name=="complete.json"?"complete":"conflict";
   if((string)v["state"]!=state||(string)v["phase"]!=phase||!(bool)v["privateArtifactsCreated"]||(v["expectedSha256"]==null)!=(v["expectedAclSha256"]==null))throw new Problem("recovery-graph-phase-invalid");
   foreach(string key in new[]{"expectedSha256","expectedAclSha256","desiredAclPolicy"})if(!Object.Equals(v[key],g.First[key]))throw new Problem("recovery-graph-intent-changed");
   if(!SameMetadata(v["draftIdentity"],g.First["draftIdentity"])||(bool)v["captured"]!=(v["capturedIdentity"]!=null))throw new Problem("recovery-graph-identity-changed");
   foreach(string key in new[]{"capturedIdentity","draftIdentity"})if(v[key]!=null&&((string)Map(v[key])["ownerSid"]!=c.User||(bool)Map(v[key])["readOnly"]||(bool)Map(v[key])["encrypted"]))throw new Problem("recovery-graph-owner-invalid");
   if(name=="prepared.json"){
    if((string)v["code"]!="draft-file-flushed"||(bool)v["originalMutationAttempted"]||(bool)v["captured"]||(bool)v["published"]||(bool)v["restored"])throw new Problem("recovery-graph-prepared-invalid");
   }else if(name=="captured.json"){
    if((string)v["code"]!="actual-source-captured"||(bool)v["published"]||(bool)v["restored"]||(bool)v["originalMutationAttempted"]!=(bool)v["captured"])throw new Problem("recovery-graph-capture-invalid");
   }else{
    if(g.Capture==null||!SameMetadata(v["capturedIdentity"],g.Capture["capturedIdentity"])||(bool)v["captured"]!=(bool)g.Capture["captured"])throw new Problem("recovery-graph-terminal-invalid");
    if(name=="complete.json"){
     bool published=g.First["draftIdentity"]!=null;
     if((bool)v["published"]!=published||(bool)v["restored"]||(string)v["code"]!=(published?"published":"deleted")||(bool)v["originalMutationAttempted"]!=((bool)v["captured"]||published))throw new Problem("recovery-graph-complete-invalid");
    }else if((bool)v["published"]||((bool)v["restored"]&&!(bool)v["captured"])||!Regex.IsMatch((string)v["code"],"^(expected-source-conflict|new-occupant-retained)$"))throw new Problem("recovery-graph-conflict-invalid");
   }
  }
  return g;
 }
 static void SameHashes(Graph actual,object expected){
  var hashes=Map(expected);Keys(hashes,PhaseNames);foreach(string name in PhaseNames)if(HashOrNull(hashes[name])!=(string)actual.Hashes[name])throw new Problem("recovery-source-logs-changed");
 }
 static void RecoveryRecord(Context c,Dictionary<string,object> d){
  Keys(d,"format","schemaVersion","originalOperationId","recoveryOperationId","basename","parent","expectedBeforeSha256","expectedBeforeAclSha256","expectedAfterSha256","phaseHashes","capturedIdentity","childExpectedSha256","childExpectedAclSha256");
  if((string)d["format"]!="tongzhou-windows-preservation-recovery"||!(d["schemaVersion"] is int)||(int)d["schemaVersion"]!=1||(string)d["originalOperationId"]!=c.Operation||(string)d["recoveryOperationId"]!=c.RecoveryOperation||(string)d["basename"]!=c.Leaf)throw new Problem("recovery-context-identity-mismatch");
  var parent=Map(d["parent"]);Keys(parent,"dev","ino");if((string)parent["dev"]!=c.ParentInfo.Volume.ToString(CultureInfo.InvariantCulture)||(string)parent["ino"]!=FileId(c.ParentInfo).ToString(CultureInfo.InvariantCulture))throw new Problem("recovery-context-parent-mismatch");
  if(HashOrNull(d["expectedBeforeSha256"])!=c.ExpectedHash||HashOrNull(d["expectedBeforeAclSha256"])!=c.ExpectedAcl||HashOrNull(d["expectedAfterSha256"])!=c.ExpectedAfterHash)throw new Problem("recovery-goal-mismatch");
  HashOrNull(d["childExpectedSha256"]);HashOrNull(d["childExpectedAclSha256"]);if((d["childExpectedSha256"]==null)!=(d["childExpectedAclSha256"]==null))throw new Problem("recovery-child-goal-invalid");
  var phases=Map(d["phaseHashes"]);Keys(phases,PhaseNames);foreach(string name in PhaseNames)HashOrNull(phases[name]);CheckMetadata(d["capturedIdentity"]);
 }
 // Read-only reconciliation is separate from the legacy metadata observation.
 // Hold the exact activity records against writers/deletion through the whole
 // graph check. A missing record, live writer or incomplete recovery is never
 // inferred to be a completed write from the current target's content alone.
 static bool HoldInactive(Context c,out string marker){
  marker=null;
  try{
   var h=Relative(c.Bucket,"active.lock",READ|CONTROL|SYNC,SHARE_READ,OPEN,false,null,true);
   if(h==null)return true;c.Hold(h);Metadata(h,c.User,true);
   marker=Utf8.GetString(ReadContent(h,128));
   if(marker!=""&&marker!=c.Operation)throw new Problem("verification-activity-identity-mismatch");
   return true;
  }catch(Problem e){if(e.Native!=ERROR_SHARING)throw;return false;}
 }
 static Dictionary<string,object> Verification(Context c,string state,string reason,bool active=false,bool relatedActive=false){
  var hashes=new Dictionary<string,object>();foreach(string name in PhaseNames)hashes[name]=null;
  return new Dictionary<string,object>{{"format","tongzhou-windows-preservation-verification"},{"schemaVersion",1},{"state",state},{"reason",reason},
   {"operationId",c.Operation},{"basename",c.Leaf},{"parent",new Dictionary<string,object>{{"dev",c.ParentInfo.Volume.ToString(CultureInfo.InvariantCulture)},{"ino",FileId(c.ParentInfo).ToString(CultureInfo.InvariantCulture)}}},
   {"terminal",false},{"active",active},{"relatedActive",relatedActive},{"retired",false},{"phaseHashes",hashes},{"phases",new Dictionary<string,object>()},{"receipt",null},
   {"capturedFile",null},{"draftFile",null},{"targetFile",null},{"capturedChanged",false},{"draftChanged",false},{"targetChanged",false},
   {"recoveryContext",null},{"contextSha256",null},{"contextRole",null},{"dispatchValidated",false},{"durability","file-flushed-directory-durability-unverified"}};
 }
 static Dictionary<string,object> VerifiedContext(Context c,Dictionary<string,object> value,bool source){
  Keys(value,"format","schemaVersion","originalOperationId","recoveryOperationId","basename","parent","expectedBeforeSha256","expectedBeforeAclSha256","expectedAfterSha256","phaseHashes","capturedIdentity","childExpectedSha256","childExpectedAclSha256");
  string original=Text(value["originalOperationId"],36),recovery=Text(value["recoveryOperationId"],36);
  if((string)value["format"]!="tongzhou-windows-preservation-recovery"||!(value["schemaVersion"] is int)||(int)value["schemaVersion"]!=1||!Uuid.IsMatch(original)||!Uuid.IsMatch(recovery)||original==recovery||(string)value["basename"]!=c.Leaf||c.Operation!=(source?original:recovery))throw new Problem("verification-context-identity-mismatch");
  var p=Map(value["parent"]);Keys(p,"dev","ino");
  if((string)p["dev"]!=c.ParentInfo.Volume.ToString(CultureInfo.InvariantCulture)||(string)p["ino"]!=FileId(c.ParentInfo).ToString(CultureInfo.InvariantCulture))throw new Problem("verification-context-parent-mismatch");
  string before=HashOrNull(value["expectedBeforeSha256"]),beforeAcl=HashOrNull(value["expectedBeforeAclSha256"]),after=HashOrNull(value["expectedAfterSha256"]);
  string child=HashOrNull(value["childExpectedSha256"]),childAcl=HashOrNull(value["childExpectedAclSha256"]);
  if((before==null)!=(beforeAcl==null)||(child==null)!=(childAcl==null))throw new Problem("verification-context-acl-pair-mismatch");
  var phases=Map(value["phaseHashes"]);Keys(phases,PhaseNames);foreach(string name in PhaseNames)HashOrNull(phases[name]);
  CheckMetadata(value["capturedIdentity"]);
  if(value["capturedIdentity"]!=null){
   var m=Map(value["capturedIdentity"]);
   if((string)m["dev"]!=(string)p["dev"]||(string)m["ownerSid"]!=c.User||(bool)m["readOnly"]||(bool)m["encrypted"]||MetadataHash(m)!=before||MetadataAcl(m)!=beforeAcl)throw new Problem("verification-context-capture-mismatch");
  }
  return value;
 }
 static void VerifyRecoveryGraph(Graph source,Graph recovery,Dictionary<string,object> context){
  SameHashes(source,context["phaseHashes"]);
  var first=source.First;
  if(first!=null&&(!Object.Equals(first["expectedSha256"],context["expectedBeforeSha256"])||!Object.Equals(first["expectedAclSha256"],context["expectedBeforeAclSha256"])||MetadataHash(first["draftIdentity"])!=(string)context["expectedAfterSha256"]||(string)first["desiredAclPolicy"]=="restore-captured"))throw new Problem("verification-source-goal-mismatch");
  first=recovery.First;
  string policy=context["expectedBeforeSha256"]!=null?"restore-captured":context["childExpectedSha256"]==null?"private-current-user":"preserve-source";
  if(first!=null&&(!Object.Equals(first["expectedSha256"],context["childExpectedSha256"])||!Object.Equals(first["expectedAclSha256"],context["childExpectedAclSha256"])||MetadataHash(first["draftIdentity"])!=(string)context["expectedBeforeSha256"]||(context["expectedBeforeSha256"]!=null&&MetadataAcl(first["draftIdentity"])!=(string)context["expectedBeforeAclSha256"])||(string)first["desiredAclPolicy"]!=policy))throw new Problem("verification-recovery-goal-mismatch");
 }
 static object Verify(Context c){
  c.Phase="verify";
  c.Bucket=c.Hold(Relative(c.Parent,c.BucketName,TRAVERSE|ATTR|CONTROL|SYNC,SHARE_READ|SHARE_WRITE,OPEN,true,null,true));
  if(c.Bucket==null)return Verification(c,"absent","operation-not-created");
  SecurityOf(c.Bucket,c.User,true,false);if((Info(c.Bucket).Attributes&ATTRIBUTE_REPARSE)!=0)throw new Problem("reparse-recovery-rejected");
  string marker;
  if(!HoldInactive(c,out marker))return Verification(c,"active","operation-active",true);
  if(marker==null)return Verification(c,"incomplete","missing-activity-lock");
  var graph=ReadGraph(c);
  string sourceHash,originHash;
  var sourceContext=ReadPrivateJson(c,c.Bucket,"recovery.context.json",out sourceHash);
  var originContext=ReadPrivateJson(c,c.Bucket,"recovery.origin.json",out originHash);
  if(sourceContext!=null&&originContext!=null)throw new Problem("verification-nested-recovery-rejected");
  var context=sourceContext??originContext;bool retired=sourceContext!=null;string contextHash=sourceHash??originHash;
  Context related=null;Graph relatedGraph=null;
  try{
   if(context!=null){
    VerifiedContext(c,context,retired);HoldRecoveryBinding(c,c.Bucket,retired?"recovery.context.json":"recovery.origin.json",contextHash);
    related=new Context{User=c.User,Leaf=c.Leaf,Operation=(string)context[retired?"recoveryOperationId":"originalOperationId"],Parent=c.Parent,ParentInfo=c.ParentInfo,ParentSecurity=c.ParentSecurity};
    related.Bucket=related.Hold(Relative(c.Parent,related.BucketName,TRAVERSE|ATTR|CONTROL|SYNC,SHARE_READ|SHARE_WRITE,OPEN,true,null,true));
    if(related.Bucket==null)return Verification(c,"incomplete","recovery-binding-incomplete");
    SecurityOf(related.Bucket,c.User,true,false);if((Info(related.Bucket).Attributes&ATTRIBUTE_REPARSE)!=0)throw new Problem("reparse-recovery-rejected");
    string relatedMarker;
    if(!HoldInactive(related,out relatedMarker))return Verification(c,"incomplete","related-operation-active",false,true);
    if(relatedMarker==null)return Verification(c,"incomplete","related-activity-lock-missing");
    string pairedHash;var paired=ReadPrivateJson(related,related.Bucket,retired?"recovery.origin.json":"recovery.context.json",out pairedHash);
    if(paired==null||pairedHash!=contextHash)throw new Problem("verification-recovery-binding-mismatch");
    VerifiedContext(related,paired,!retired);HoldRecoveryBinding(related,related.Bucket,retired?"recovery.origin.json":"recovery.context.json",pairedHash);
    // A recovery child must never be treated as an independently recoverable
    // source. Both directions of the immutable context are checked.
    string unexpectedHash;var unexpected=ReadPrivateJson(related,related.Bucket,retired?"recovery.context.json":"recovery.origin.json",out unexpectedHash);
    if(unexpected!=null)throw new Problem("verification-nested-recovery-rejected");
    if((retired?relatedMarker:marker)!=(string)context["recoveryOperationId"])throw new Problem("verification-recovery-activity-mismatch");
    relatedGraph=ReadGraph(related);
    var originalGraph=retired?graph:relatedGraph;var recoveryGraph=retired?relatedGraph:graph;
    VerifyRecoveryGraph(originalGraph,recoveryGraph,context);
    var originalContext=retired?c:related;
    if(!SameMetadata(context["capturedIdentity"],Observe(originalContext,originalContext.Bucket,"captured")))throw new Problem("verification-original-capture-changed");
   }else if(marker!=c.Operation)return Verification(c,"incomplete","activity-marker-incomplete");
   object capturedFile=Observe(c,c.Bucket,"captured"),draftFile=Observe(c,c.Bucket,"draft"),targetFile=Observe(c,c.Parent,c.Leaf);
   var terminal=graph.Terminal;
   object expectedCapture=retired?context["capturedIdentity"]:terminal!=null?((bool)terminal["captured"]&&!(bool)terminal["restored"]?terminal["capturedIdentity"]:null):graph.Capture!=null?graph.Capture["capturedIdentity"]:null;
   bool capturedChanged=!SameMetadata(expectedCapture,capturedFile);
   bool draftRetained=graph.First!=null&&graph.First["draftIdentity"]!=null&&(terminal==null||!(bool)terminal["published"]);
   bool draftChanged=draftRetained?!SameMetadata(graph.First["draftIdentity"],draftFile):draftFile!=null;
   bool targetChanged=terminal!=null&&((bool)terminal["published"]?!SameMetadata(terminal["draftIdentity"],targetFile):(string)terminal["state"]=="applied"?targetFile!=null:false);
   bool complete=terminal!=null&&!capturedChanged&&!draftChanged&&!retired;
   string reason=capturedChanged?"captured-file-changed":draftChanged?"draft-file-changed":retired?"source-permanently-sealed":terminal==null?"no-terminal-checkpoint":targetChanged?"target-changed":"terminal-observed";
   var result=Verification(c,retired?"retired":complete?(string)terminal["state"]:"incomplete",reason);
   result["terminal"]=complete;result["retired"]=retired;result["phaseHashes"]=graph.Hashes;result["phases"]=graph.Phases;result["receipt"]=terminal;
   result["capturedFile"]=capturedFile;result["draftFile"]=draftFile;result["targetFile"]=targetFile;result["capturedChanged"]=capturedChanged;result["draftChanged"]=draftChanged;result["targetChanged"]=targetChanged;
   result["recoveryContext"]=context;result["contextSha256"]=contextHash;result["contextRole"]=context==null?null:retired?"source":"recovery";
   SameHashes(ReadGraph(c),graph.Hashes);if(related!=null)SameHashes(ReadGraph(related),relatedGraph.Hashes);
   if(!SameMetadata(capturedFile,Observe(c,c.Bucket,"captured"))||!SameMetadata(draftFile,Observe(c,c.Bucket,"draft"))||!SameMetadata(targetFile,Observe(c,c.Parent,c.Leaf)))throw new Problem("verification-files-changed");
   if(SecurityOf(c.Parent,c.User,true,false).Hash!=c.ParentSecurity.Hash)throw new Problem("verification-parent-acl-changed");
   return result;
  }finally{if(related!=null)related.Dispose();}
 }
 static Context RecoveryChild(Context c){return new Context{User=c.User,Leaf=c.Leaf,Operation=c.RecoveryOperation,Parent=c.Parent,ParentInfo=c.ParentInfo,ParentSecurity=c.ParentSecurity};}
 static void HoldRecoveryBinding(Context c,SafeFileHandle directory,string name,string digest){
  var h=c.Hold(Relative(directory,name,READ|CONTROL|SYNC,SHARE_READ,OPEN,false,null,false));
  if(Size(Info(h))>32768||(string)Metadata(h,c.User,true)["sha256"]!=digest)throw new Problem("recovery-binding-changed");
 }
 static Dictionary<string,object> RecoveredResult(Context c,Context child,string digest,bool duplicate){
  var graph=ReadGraph(child);var first=graph.First;var last=graph.Terminal;
  if(first==null||last==null||MetadataHash(first["draftIdentity"])!=c.ExpectedHash)throw new Problem("recovery-attempt-incomplete-no-replay");
  object captured=Observe(child,child.Bucket,"captured");
  if((bool)last["captured"]&&!(bool)last["restored"]&&!SameMetadata(last["capturedIdentity"],captured))throw new Problem("recovery-child-captured-changed");
  if((string)last["state"]=="applied"){
   object target=Observe(child,child.Parent,child.Leaf);
   if(MetadataHash(target)!=c.ExpectedHash||(c.ExpectedHash!=null&&MetadataAcl(target)!=c.ExpectedAcl))throw new Problem("recovery-result-changed");
  }
  return new Dictionary<string,object>{{"format","tongzhou-windows-recovered-file"},{"schemaVersion",1},{"state",(string)last["state"]=="applied"?"recovered":"conflict"},{"originalOperationId",c.Operation},{"recoveryOperationId",c.RecoveryOperation},{"contextSha256",digest},{"duplicate",duplicate},{"receipt",last},{"dispatchValidated",false},{"durability","file-flushed-directory-durability-unverified"}};
 }
 static object Recover(Context c){
  c.Phase="recover-claim";
  c.Bucket=c.Hold(Relative(c.Parent,c.BucketName,TRAVERSE|ATTR|CONTROL|SYNC,SHARE_READ|SHARE_WRITE,OPEN_IF,true,BucketSecurity(c.User,c.ParentSecurity),false));
  SecurityOf(c.Bucket,c.User,true,false);if((Info(c.Bucket).Attributes&ATTRIBUTE_REPARSE)!=0)throw new Problem("reparse-recovery-rejected");
  // OPEN_IF plus exclusive sharing closes the legacy pre-lock window too:
  // a frozen source uses CREATE for active.lock and can never acquire it later.
  c.Active=c.Hold(Relative(c.Bucket,"active.lock",READ|WRITE|CONTROL|SYNC,0,OPEN_IF,false,PrivateSecurity(c.User,c.ParentSecurity),false));Metadata(c.Active,c.User,true);
  c.Artifacts=true;
  var graph=ReadGraph(c);var first=graph.First;
  if(first!=null&&(!Object.Equals(first["expectedSha256"],c.ExpectedHash)||!Object.Equals(first["expectedAclSha256"],c.ExpectedAcl)||MetadataHash(first["draftIdentity"])!=c.ExpectedAfterHash||(string)first["desiredAclPolicy"]=="restore-captured"))throw new Problem("recovery-source-goal-mismatch");
  string markerHash;var marker=ReadPrivateJson(c,c.Bucket,"recovery.context.json",out markerHash);
  using(var child=RecoveryChild(c)){
   if(marker!=null){
    c.CaptureAttempted=true;RecoveryRecord(c,marker);SameHashes(graph,marker["phaseHashes"]);
    HoldRecoveryBinding(c,c.Bucket,"recovery.context.json",markerHash);
    if(!SameMetadata(marker["capturedIdentity"],Observe(c,c.Bucket,"captured")))throw new Problem("recovery-source-captured-changed");
    child.Bucket=child.Hold(Relative(child.Parent,child.BucketName,TRAVERSE|ATTR|CONTROL|SYNC,SHARE_READ|SHARE_WRITE,OPEN,true,null,false));SecurityOf(child.Bucket,c.User,true,false);
    string originHash;var origin=ReadPrivateJson(child,child.Bucket,"recovery.origin.json",out originHash);if(origin==null||originHash!=markerHash)throw new Problem("recovery-origin-mismatch");RecoveryRecord(c,origin);
    HoldRecoveryBinding(child,child.Bucket,"recovery.origin.json",markerHash);
    using(var inactive=Relative(child.Bucket,"active.lock",READ|CONTROL|SYNC,SHARE_READ|SHARE_WRITE|SHARE_DELETE,OPEN,false,null,false)){}
    var prior=ReadGraph(child);if(prior.First==null||!Object.Equals(prior.First["expectedSha256"],marker["childExpectedSha256"])||!Object.Equals(prior.First["expectedAclSha256"],marker["childExpectedAclSha256"]))throw new Problem("recovery-child-binding-mismatch");
    return RecoveredResult(c,child,markerHash,true);
   }
   c.Phase="recover-validate";
   // Hold the captured original against deletion and writers through the entire
   // new transaction. A new copy is written; this handle is never renamed.
   var old=c.Hold(Relative(c.Bucket,"captured",READ|CONTROL|SYNC,SHARE_READ,OPEN,false,null,true));object original=old==null?null:Metadata(old,c.User,true);
   if(original!=null&&((bool)Map(original)["readOnly"]||(bool)Map(original)["encrypted"]))throw new Problem("recovery-original-attributes-unsupported");
   if(original!=null&&graph.First==null)throw new Problem("recovery-graph-missing-prepared");
   if(graph.Capture!=null){bool retained=(bool)graph.Capture["captured"]&&(graph.Terminal==null||!(bool)graph.Terminal["restored"]);
    if(retained&&!SameMetadata(graph.Capture["capturedIdentity"],original)||!retained&&original!=null)throw new Problem("recovery-source-captured-changed");}
   if(original!=null&&(MetadataHash(original)!=c.ExpectedHash||MetadataAcl(original)!=c.ExpectedAcl||c.ExpectedHash==null))throw new Problem("recovery-original-mismatch");
   // Obtain the same deny-writer/delete handle used by Preserve before creating
   // the recovery child or publishing either binding record. A legacy source
   // paused before its own lock is rejected here rather than silently replayed.
   child.Source=child.Hold(Relative(c.Parent,c.Leaf,READ|DELETE|CONTROL|SYNC,SHARE_READ,OPEN,false,null,true));child.SourcePreopened=true;
   object target=child.Source==null?null:Metadata(child.Source,c.User,true);
   if(target!=null&&((bool)Map(target)["readOnly"]||(bool)Map(target)["encrypted"]))throw new Problem("recovery-target-attributes-unsupported");
   string targetHash=MetadataHash(target),targetAcl=MetadataAcl(target);
   bool before=targetHash==c.ExpectedHash&&(targetHash==null||targetAcl==c.ExpectedAcl);
   bool after=targetHash==c.ExpectedAfterHash&&(targetHash==null||(first!=null&&targetAcl==MetadataAcl(first["draftIdentity"])));
   if(!before&&!after&&!(target==null&&original!=null))throw new Problem("recovery-target-external-change");
   if(c.ExpectedHash!=null){
    SafeFileHandle donor=old;
    if(donor==null&&before)donor=c.Hold(Relative(c.Parent,c.Leaf,READ|CONTROL|SYNC,SHARE_READ|SHARE_DELETE,OPEN,false,null,false));
    if(donor==null)throw new Problem("recovery-original-missing");var meta=Metadata(donor,c.User,true);
    if(MetadataHash(meta)!=c.ExpectedHash||MetadataAcl(meta)!=c.ExpectedAcl)throw new Problem("recovery-original-mismatch");
    child.Draft=ReadContent(donor,Limit);child.RecoveryDesired=SecurityOf(donor,c.User,true,false);
   }
   child.ExpectedHash=targetHash;child.ExpectedAcl=targetAcl;child.Policy=c.ExpectedHash!=null?"restore-captured":targetHash==null?"private-current-user":"preserve-source";
   child.Preallocated=true;child.Phase="recover-reserve";
   child.Bucket=child.Hold(Relative(child.Parent,child.BucketName,TRAVERSE|ATTR|CONTROL|SYNC,SHARE_READ|SHARE_WRITE,CREATE,true,BucketSecurity(c.User,c.ParentSecurity),false));child.Artifacts=true;
   child.Active=child.Hold(Relative(child.Bucket,"active.lock",READ|WRITE|CONTROL|SYNC,0,CREATE,false,PrivateSecurity(c.User,c.ParentSecurity),false));WriteBytes(child.Active,Utf8.GetBytes(child.Operation));
   var context=new Dictionary<string,object>{{"format","tongzhou-windows-preservation-recovery"},{"schemaVersion",1},{"originalOperationId",c.Operation},{"recoveryOperationId",c.RecoveryOperation},{"basename",c.Leaf},{"parent",new Dictionary<string,object>{{"dev",c.ParentInfo.Volume.ToString(CultureInfo.InvariantCulture)},{"ino",FileId(c.ParentInfo).ToString(CultureInfo.InvariantCulture)}}},{"expectedBeforeSha256",c.ExpectedHash},{"expectedBeforeAclSha256",c.ExpectedAcl},{"expectedAfterSha256",c.ExpectedAfterHash},{"phaseHashes",graph.Hashes},{"capturedIdentity",original},{"childExpectedSha256",targetHash},{"childExpectedAclSha256",targetAcl}};
   byte[] binding=Utf8.GetBytes(Serializer().Serialize(context));string bindingHash=Digest(binding);
   using(var h=Relative(child.Bucket,"recovery.origin.json",WRITE|CONTROL|SYNC,SHARE_READ,CREATE,false,PrivateSecurity(c.User,c.ParentSecurity),false))WriteBytes(h,binding);
   using(var h=Relative(c.Bucket,"recovery.context.json",WRITE|CONTROL|SYNC,SHARE_READ,CREATE,false,PrivateSecurity(c.User,c.ParentSecurity),false))WriteBytes(h,binding);
   HoldRecoveryBinding(c,c.Bucket,"recovery.context.json",bindingHash);HoldRecoveryBinding(child,child.Bucket,"recovery.origin.json",bindingHash);
   c.CaptureAttempted=true;c.Phase="recover-apply";
   if(SecurityOf(c.Parent,c.User,true,false).Hash!=c.ParentSecurity.Hash)throw new Problem("recovery-parent-acl-changed");
   Preserve(child);
   SameHashes(ReadGraph(c),graph.Hashes);if(!SameMetadata(original,Observe(c,c.Bucket,"captured")))throw new Problem("recovery-source-captured-changed");
   if(SecurityOf(c.Parent,c.User,true,false).Hash!=c.ParentSecurity.Hash)throw new Problem("recovery-parent-acl-changed");
   return RecoveredResult(c,child,bindingHash,false);
  }
 }
 public static string Run(string json){Context c=null;try{Abi();c=Request(json);object result=c.Snapshot?Snapshot(c):c.Inspect?Inspect(c):c.Verify?Verify(c):c.Recover?Recover(c):(object)Preserve(c);return Serializer().Serialize(result);}catch(Problem e){return Serializer().Serialize(Result(c,c!=null&&c.CaptureAttempted?"unknown":"rejected",e.Code,e.Native));}catch{return Serializer().Serialize(Result(c,c!=null&&c.CaptureAttempted?"unknown":"rejected","unexpected-native-error"));}finally{if(c!=null)c.Dispose();}}
}
