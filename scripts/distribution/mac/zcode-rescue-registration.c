/* Publisher-built, fixed-FD Mac rescue writer. This is not an authorization.
 * fd 3: an already opened read-only original registration; fd 4: an already
 * opened private rescue directory. No paths, commands or account data are read.
 * Apple SDK: fcntl.h openat/O_NOFOLLOW; sys/stdio.h renameatx_np/RENAME_EXCL;
 * CommonCrypto/CommonDigest.h CC_SHA256. Minimum deployment target: macOS 13.5. */
#include <CommonCrypto/CommonDigest.h>
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/stdio.h>
#include <unistd.h>

#define MAX_BYTES (100 * 1024)
static const char *pending_name=".zcode-host-deployment.pending";
static const char *final_name="zcode-host-deployment.json";
static const char *phase="verify";
static bool created=false,published=false;
static int output=-1;

static int reject(const char *code) {
  int saved=errno;
  if(output>=0) { (void)close(output); output=-1; }
  /* Never remove a partial file or a different owner's state on failure. */
  (void)printf("{\"format\":\"tongzhou-zcode-rescue-file\",\"schemaVersion\":1,\"state\":\"failed\",\"code\":\"%s\",\"phase\":\"%s\",\"created\":%s,\"published\":%s,\"errno\":%d}\n",
    code,phase,created?"true":"false",published?"true":"false",saved);
  return 1;
}
static bool decimal(const char *text,uint64_t *value) {
  if(!text||!*text||(*text=='0'&&text[1]))return false;
  for(const char *p=text;*p;++p)if(*p<'0'||*p>'9')return false;
  errno=0;char *end=NULL;unsigned long long result=strtoull(text,&end,10);
  if(errno||!end||*end)return false;*value=(uint64_t)result;return true;
}
static bool hex_digest(const char *text) {
  if(!text||strlen(text)!=64)return false;
  for(size_t n=0;n<64;n++)if(!((text[n]>='0'&&text[n]<='9')||(text[n]>='a'&&text[n]<='f')))return false;
  return true;
}
static bool same_time(struct timespec a,struct timespec b) {return a.tv_sec==b.tv_sec&&a.tv_nsec==b.tv_nsec;}
static bool same_directory(const struct stat *a,const struct stat *b) {
  return S_ISDIR(b->st_mode)&&a->st_dev==b->st_dev&&a->st_ino==b->st_ino&&
    a->st_uid==b->st_uid&&a->st_gid==b->st_gid&&a->st_mode==b->st_mode&&
    same_time(a->st_birthtimespec,b->st_birthtimespec);
}
static bool same_file(const struct stat *a,const struct stat *b) {
  return S_ISREG(b->st_mode)&&a->st_dev==b->st_dev&&a->st_ino==b->st_ino&&a->st_size==b->st_size&&
    a->st_uid==b->st_uid&&a->st_gid==b->st_gid&&a->st_mode==b->st_mode&&a->st_nlink==b->st_nlink&&
    same_time(a->st_birthtimespec,b->st_birthtimespec)&&same_time(a->st_mtimespec,b->st_mtimespec)&&same_time(a->st_ctimespec,b->st_ctimespec);
}
static bool source_safe(const struct stat *s) {
  return S_ISREG(s->st_mode)&&s->st_nlink==1&&s->st_uid==getuid()&&!(s->st_mode&0077)&&
    !(s->st_mode&07000)&&s->st_size>0&&s->st_size<=MAX_BYTES;
}
static bool directory_safe(const struct stat *s) {return S_ISDIR(s->st_mode)&&s->st_uid==getuid()&&!(s->st_mode&0077)&&!(s->st_mode&07000);}
static bool read_exact(int fd,unsigned char *bytes,size_t size) {
  size_t at=0;
  while(at<size) {ssize_t n=pread(fd,bytes+at,size-at,(off_t)at);if(n<0&&errno==EINTR)continue;if(n<=0)return false;at+=(size_t)n;}
  unsigned char extra;ssize_t n;do{n=pread(fd,&extra,1,(off_t)size);}while(n<0&&errno==EINTR);
  return n==0;
}
static void digest(const unsigned char *bytes,size_t size,char result[65]) {
  unsigned char sum[CC_SHA256_DIGEST_LENGTH];CC_SHA256(bytes,(CC_LONG)size,sum);
  for(size_t n=0;n<sizeof(sum);n++)(void)snprintf(result+n*2,3,"%02x",sum[n]);result[64]='\0';
}
static bool source_unchanged(const struct stat *pin,const unsigned char *bytes,size_t size) {
  struct stat a,b;unsigned char again[MAX_BYTES];
  if(fstat(3,&a)||!same_file(pin,&a)||!source_safe(&a)||!read_exact(3,again,size)||fstat(3,&b)||!same_file(pin,&b))return false;
  return !memcmp(bytes,again,size);
}
static bool directory_unchanged(const struct stat *pin) {struct stat now;return !fstat(4,&now)&&directory_safe(&now)&&same_directory(pin,&now);}

int main(int argc,char **argv) {
  /* Metadata only, supplied by the fixed parent. Never a filesystem path. */
  uint64_t source_dev,source_ino,source_size,directory_dev,directory_ino;
  if(argc!=7||!hex_digest(argv[1])||!decimal(argv[2],&source_dev)||!decimal(argv[3],&source_ino)||
    !decimal(argv[4],&source_size)||!decimal(argv[5],&directory_dev)||!decimal(argv[6],&directory_ino))return reject("invalid-request");
  if(getuid()!=geteuid())return reject("privilege-mismatch");
  struct stat source,directory,current,final_info;
  if(fstat(3,&source)||!source_safe(&source)||(uint64_t)source.st_dev!=source_dev||(uint64_t)source.st_ino!=source_ino||
    (uint64_t)source.st_size!=source_size||(fcntl(3,F_GETFL)&O_ACCMODE)!=O_RDONLY)return reject("source-unsafe");
  if(fstat(4,&directory)||!directory_safe(&directory)||(uint64_t)directory.st_dev!=directory_dev||
    (uint64_t)directory.st_ino!=directory_ino||(fcntl(4,F_GETFL)&O_ACCMODE)!=O_RDONLY)return reject("directory-unsafe");
  unsigned char bytes[MAX_BYTES];size_t size=(size_t)source.st_size;char sum[65];
  if(!read_exact(3,bytes,size)||!source_unchanged(&source,bytes,size))return reject("source-changed");
  digest(bytes,size,sum);if(strcmp(sum,argv[1]))return reject("source-digest-changed");
  if(!directory_unchanged(&directory))return reject("directory-changed");
  if(fstatat(4,final_name,&current,AT_SYMLINK_NOFOLLOW)==0)return reject("destination-exists");
  if(errno!=ENOENT)return reject("destination-unavailable");
  phase="create-pending";
  output=openat(4,pending_name,O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW|O_CLOEXEC,0600);
  if(output<0)return reject("pending-exists-or-unavailable");created=true;
  if(fstat(output,&current)||current.st_size!=0||!S_ISREG(current.st_mode)||
    current.st_uid!=getuid()||current.st_nlink!=1||(current.st_mode&07777)!=0600||current.st_dev!=directory.st_dev)return reject("pending-unsafe");
  phase="write-pending";size_t at=0;
  while(at<size) {ssize_t n=write(output,bytes+at,size-at);if(n<0&&errno==EINTR)continue;if(n<=0)return reject("write-failed");at+=(size_t)n;}
  if(fsync(output))return reject("file-sync-failed");
  if(fstat(output,&final_info)||!source_safe(&final_info)||final_info.st_size!=(off_t)size||(final_info.st_mode&07777)!=0600||
    fstatat(4,pending_name,&current,AT_SYMLINK_NOFOLLOW)||!same_file(&final_info,&current))return reject("pending-changed");
  if(!source_unchanged(&source,bytes,size))return reject("source-changed");
  if(!directory_unchanged(&directory))return reject("directory-changed");
  phase="publish";
  if(renameatx_np(4,pending_name,4,final_name,RENAME_EXCL))return reject("publish-failed");published=true;
  phase="sync-directory";
  if(fsync(4))return reject("directory-sync-failed");
  if(!directory_unchanged(&directory)||!source_unchanged(&source,bytes,size))return reject("identity-changed");
  if(fstat(output,&final_info)||fstatat(4,final_name,&current,AT_SYMLINK_NOFOLLOW)||!same_file(&final_info,&current)||
    !source_safe(&final_info)||final_info.st_size!=(off_t)size||(final_info.st_mode&07777)!=0600)return reject("destination-changed");
  if(close(output)){output=-1;return reject("file-close-failed");}output=-1;
  phase="complete";
  if(printf("{\"format\":\"tongzhou-zcode-rescue-file\",\"schemaVersion\":1,\"state\":\"copied\",\"source\":{\"dev\":\"%" PRIu64 "\",\"ino\":\"%" PRIu64 "\",\"size\":%zu,\"sha256\":\"%s\"},\"targetDirectory\":{\"dev\":\"%" PRIu64 "\",\"ino\":\"%" PRIu64 "\"},\"targetFile\":{\"dev\":\"%" PRIu64 "\",\"ino\":\"%" PRIu64 "\",\"size\":%zu,\"sha256\":\"%s\"},\"fileSynced\":true,\"directorySynced\":true}\n",
    (uint64_t)source.st_dev,(uint64_t)source.st_ino,size,sum,(uint64_t)directory.st_dev,(uint64_t)directory.st_ino,
    (uint64_t)final_info.st_dev,(uint64_t)final_info.st_ino,size,sum)<0||fflush(stdout))return 1;
  return 0;
}
