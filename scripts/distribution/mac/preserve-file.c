/* Fixed dirfd preservation transaction. No existing entry is overwritten.
 * fd3=bound owner directory; fd4=complete readonly draft, when supplied.
 * Apple APIs: openat/O_NOFOLLOW, renameatx_np(RENAME_EXCL), fsync, fstat. */
#include <CommonCrypto/CommonDigest.h>
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/stdio.h>
#include <sys/file.h>
#include <unistd.h>
#include <dirent.h>
#define LIMIT (8*1024*1024)
static char bucket_name[80],quoted_name[1024],captured_hash[65];
static const char *leaf,*operation,*expected,*draft_hash,*phase="verify";
static bool has_draft=false,has_capture=false,published=false,restored=false,created=false;
static int bucket=-1,captured=-1,draft=-1,operation_lock=-1;
static struct stat parent_pin,bucket_pin,capture_pin,draft_pin;
static uint64_t draft_bytes=0;
static unsigned expected_mode=0,desired_mode=0600;static bool check_mode=false;
static char recovery_context[8192];static unsigned recovery_input_mode=0600;static struct stat recovery_source_pin;
static bool digits(const char*s,uint64_t*v){if(!s||!*s||(*s=='0'&&s[1]))return false;for(const char*p=s;*p;p++)if(*p<'0'||*p>'9')return false;errno=0;char*e;*v=strtoull(s,&e,10);return !errno&&!*e;}
static bool hex(const char*s){if(strlen(s)!=64)return false;for(int i=0;i<64;i++)if(!((s[i]>='0'&&s[i]<='9')||(s[i]>='a'&&s[i]<='f')))return false;return true;}
static bool uuid(const char*s){if(strlen(s)!=36)return false;for(int i=0;i<36;i++){if(i==8||i==13||i==18||i==23){if(s[i]!='-')return false;}else if(!((s[i]>='0'&&s[i]<='9')||(s[i]>='a'&&s[i]<='f')))return false;}return true;}
static bool name(const char*s){size_t n=strlen(s);if(!n||n>240||!strcmp(s,".")||!strcmp(s,"..")||!strncmp(s,".tongzhou-preserve-",19))return false;size_t j=0;for(size_t i=0;i<n;i++){unsigned char c=s[i];if(c<' '||c==127||c=='/'||c=='\\')return false;if(c=='"')quoted_name[j++]='\\';quoted_name[j++]=c;}quoted_name[j]=0;return true;}
static bool tm(struct timespec a,struct timespec b){return a.tv_sec==b.tv_sec&&a.tv_nsec==b.tv_nsec;}
static bool dir_same(struct stat*a,struct stat*b){return S_ISDIR(b->st_mode)&&a->st_dev==b->st_dev&&a->st_ino==b->st_ino&&a->st_uid==b->st_uid&&a->st_gid==b->st_gid&&a->st_mode==b->st_mode&&tm(a->st_birthtimespec,b->st_birthtimespec);}
static bool file_same(struct stat*a,struct stat*b){return S_ISREG(b->st_mode)&&a->st_dev==b->st_dev&&a->st_ino==b->st_ino&&a->st_size==b->st_size&&a->st_uid==b->st_uid&&a->st_mode==b->st_mode&&a->st_nlink==b->st_nlink&&tm(a->st_birthtimespec,b->st_birthtimespec)&&tm(a->st_mtimespec,b->st_mtimespec)&&tm(a->st_ctimespec,b->st_ctimespec);}
static bool directory_safe(struct stat*s){return S_ISDIR(s->st_mode)&&s->st_uid==getuid()&&!(s->st_mode&07022);}
static bool file_safe(struct stat*s){return S_ISREG(s->st_mode)&&s->st_uid==getuid()&&s->st_nlink==1&&!(s->st_mode&07002)&&s->st_size>=0&&s->st_size<=LIMIT;}
static bool parent_same(void){struct stat s;return !fstat(3,&s)&&directory_safe(&s)&&dir_same(&parent_pin,&s);}
static bool boundary_same(void){struct stat a,b;return parent_same()&&bucket>=0&&!fstat(bucket,&a)&&!fstatat(3,bucket_name,&b,AT_SYMLINK_NOFOLLOW)&&dir_same(&bucket_pin,&a)&&dir_same(&bucket_pin,&b);}
static bool sum_file(int fd,struct stat*pin,char out[65]){struct stat a,b;if(fstat(fd,&a)||!file_safe(&a))return false;CC_SHA256_CTX ctx;CC_SHA256_Init(&ctx);unsigned char bytes[65536],sum[32];off_t at=0;while(at<a.st_size){size_t want=(size_t)(a.st_size-at);if(want>sizeof(bytes))want=sizeof(bytes);ssize_t n=pread(fd,bytes,want,at);if(n<0&&errno==EINTR)continue;if(n<=0)return false;CC_SHA256_Update(&ctx,bytes,(CC_LONG)n);at+=n;}unsigned char extra;if(pread(fd,&extra,1,at)!=0||fstat(fd,&b)||!file_same(&a,&b))return false;CC_SHA256_Final(sum,&ctx);for(int i=0;i<32;i++)snprintf(out+i*2,3,"%02x",sum[i]);out[64]=0;*pin=b;return true;}
static void memory_sum(const void*bytes,size_t size,char out[65]){unsigned char sum[32];CC_SHA256(bytes,(CC_LONG)size,sum);for(int i=0;i<32;i++)snprintf(out+i*2,3,"%02x",sum[i]);out[64]=0;}
static int blob(int dir,const char*name,char bytes[8193],char sum[65]){int fd=openat(dir,name,O_RDONLY|O_NOFOLLOW|O_NONBLOCK|O_CLOEXEC);if(fd<0)return errno==ENOENT?0:-1;struct stat a,b;bool ok=!fstat(fd,&a)&&file_safe(&a)&&(a.st_mode&0777)==0600&&a.st_size>0&&a.st_size<=8192;if(!ok){close(fd);return -1;}ssize_t n=pread(fd,bytes,(size_t)a.st_size,0);ok=n==a.st_size&&!fstat(fd,&b)&&file_same(&a,&b)&&!fstatat(dir,name,&a,AT_SYMLINK_NOFOLLOW)&&file_same(&a,&b);close(fd);if(!ok)return -1;bytes[n]=0;memory_sum(bytes,(size_t)n,sum);return 1;}
static bool store_context(int dir){int fd=openat(dir,"recovery-context.json",O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW|O_CLOEXEC,0600);if(fd<0)return false;size_t size=strlen(recovery_context),at=0;while(at<size){ssize_t n=write(fd,recovery_context+at,size-at);if(n<0&&errno==EINTR)continue;if(n<=0){close(fd);return false;}at+=n;}bool ok=!fsync(fd);if(close(fd))ok=false;return ok&&!fsync(dir)&&!fsync(3);}
static void json(FILE*f,const char*state,const char*code){
 fprintf(f,"{\"format\":\"tongzhou-preserved-file\",\"schemaVersion\":1,\"state\":\"%s\",\"code\":\"%s\",\"phase\":\"%s\",\"operationId\":\"%s\",\"basename\":\"%s\",\"recoveryDirectory\":\"%s\",\"captured\":%s,\"published\":%s,\"restored\":%s,\"parent\":{\"dev\":\"%ju\",\"ino\":\"%ju\"},\"expectedSha256\":",state,code,phase,operation?operation:"",quoted_name,bucket_name,has_capture?"true":"false",published?"true":"false",restored?"true":"false",(uintmax_t)parent_pin.st_dev,(uintmax_t)parent_pin.st_ino);
 if(expected&&strcmp(expected,"-"))fprintf(f,"\"%s\"",expected);else fputs("null",f);
 fputs(",\"draftSha256\":",f);if(has_draft)fprintf(f,"\"%s\"",draft_hash);else fputs("null",f);
 fprintf(f,",\"draftBytes\":%" PRIu64 ",\"expectedMode\":",draft_bytes);if(check_mode)fprintf(f,"%u",expected_mode);else fputs("null",f);
 fprintf(f,",\"desiredMode\":%u,\"capturedIdentity\":",desired_mode);
 if(has_capture)fprintf(f,"{\"dev\":\"%ju\",\"ino\":\"%ju\",\"size\":%jd,\"mode\":%u,\"sha256\":\"%s\"}",(uintmax_t)capture_pin.st_dev,(uintmax_t)capture_pin.st_ino,(intmax_t)capture_pin.st_size,capture_pin.st_mode&07777,captured_hash);else fputs("null",f);fputs("}\n",f);
}
static bool checkpoint(const char*filename,const char*state,const char*code){if(!boundary_same())return false;int fd=openat(bucket,filename,O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW|O_CLOEXEC,0600);if(fd<0)return false;FILE*f=fdopen(fd,"w");if(!f){close(fd);return false;}json(f,state,code);bool ok=!fflush(f)&&!fsync(fd);if(fclose(f))ok=false;return ok&&!fsync(bucket)&&!fsync(3)&&boundary_same();}
static int finish(const char*state,const char*code,int status){json(stdout,state,code);fflush(stdout);if(captured>=0)close(captured);if(draft>=0)close(draft);if(bucket>=0)close(bucket);if(operation_lock>=0)close(operation_lock);return status;}
static int unknown(const char*code){return finish(created?"unknown":"rejected",code,1);}
static int conflict(const char*code){phase="conflict";if(!boundary_same())return unknown("parent-or-recovery-changed");if(has_capture){if(renameatx_np(bucket,"captured",3,leaf,RENAME_EXCL)==0){restored=true;if(fsync(bucket)||fsync(3))return unknown("restore-sync-failed");}else if(errno!=EEXIST)return unknown("restore-unproven");}if(!checkpoint("conflict.json","conflict",code))return unknown("conflict-sync-failed");return finish("conflict",code,0);}
static bool encoded_content(int fd,struct stat*pin){static const char table[]="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";unsigned char bytes[49152];off_t at=0;while(at<pin->st_size){size_t want=pin->st_size-at;if(want>sizeof(bytes))want=sizeof(bytes);ssize_t n=pread(fd,bytes,want,at);if(n<0&&errno==EINTR)continue;if(n<=0)return false;for(ssize_t i=0;i<n;i+=3){unsigned a=bytes[i],b=i+1<n?bytes[i+1]:0,c=i+2<n?bytes[i+2]:0;putchar(table[a>>2]);putchar(table[((a&3)<<4)|(b>>4)]);putchar(i+1<n?table[((b&15)<<2)|(c>>6)]:'=');putchar(i+2<n?table[c&63]:'=');}at+=n;}return true;}
static bool describe_file(int parent,const char*path,bool private_file){struct stat a,b;if(fstatat(parent,path,&a,AT_SYMLINK_NOFOLLOW)){if(errno==ENOENT){fputs("null",stdout);return true;}return false;}if(!file_safe(&a)||(private_file&&(a.st_mode&0777)!=0600)){fputs("{\"unsafe\":true}",stdout);return true;}int fd=openat(parent,path,O_RDONLY|O_NOFOLLOW|O_NONBLOCK|O_CLOEXEC);char digest[65];if(fd<0||!sum_file(fd,&b,digest)||!file_same(&a,&b)){if(fd>=0)close(fd);return false;}printf("{\"dev\":\"%ju\",\"ino\":\"%ju\",\"size\":%jd,\"mode\":%u,\"sha256\":\"%s\",\"contentBase64\":\"",(uintmax_t)b.st_dev,(uintmax_t)b.st_ino,(intmax_t)b.st_size,b.st_mode&07777,digest);bool ok=encoded_content(fd,&b);fputs("\"}",stdout);struct stat c;char after[65];ok=ok&&sum_file(fd,&c,after)&&!strcmp(digest,after)&&file_same(&b,&c)&&!fstatat(parent,path,&a,AT_SYMLINK_NOFOLLOW)&&file_same(&c,&a);close(fd);return ok;}
static int inspect(int argc,char**argv){uint64_t dev,ino;leaf=argv[2];operation=argv[3];if(argc!=6||!name(leaf)||!uuid(operation)||!digits(argv[4],&dev)||!digits(argv[5],&ino)||fstat(3,&parent_pin)||!directory_safe(&parent_pin)||(uint64_t)parent_pin.st_dev!=dev||(uint64_t)parent_pin.st_ino!=ino||(fcntl(3,F_GETFL)&O_ACCMODE)!=O_RDONLY)return 1;snprintf(bucket_name,sizeof(bucket_name),".tongzhou-preserve-%s",operation);bucket=openat(3,bucket_name,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);if(bucket<0){if(errno==ENOENT){printf("{\"format\":\"tongzhou-preserved-inspection\",\"schemaVersion\":1,\"state\":\"absent\",\"operationId\":\"%s\",\"basename\":\"%s\",\"recoveryDirectory\":\"%s\"}\n",operation,quoted_name,bucket_name);return 0;}return 1;}if(fstat(bucket,&bucket_pin)||!directory_safe(&bucket_pin)||((bucket_pin.st_mode&0777)!=0700&&(bucket_pin.st_mode&0777)!=0500)||!boundary_same())return 1;
 operation_lock=openat(bucket,"operation.lock",O_RDONLY|O_NOFOLLOW|O_NONBLOCK|O_CLOEXEC);struct stat lock_info,lock_path;
 if(operation_lock<0||fstat(operation_lock,&lock_info)||!file_safe(&lock_info)||(lock_info.st_mode&0777)!=0600||lock_info.st_size!=0||fstatat(bucket,"operation.lock",&lock_path,AT_SYMLINK_NOFOLLOW)||!file_same(&lock_info,&lock_path))return 1;
 if(flock(operation_lock,LOCK_EX|LOCK_NB)){if(errno!=EWOULDBLOCK)return 1;printf("{\"format\":\"tongzhou-preserved-inspection\",\"schemaVersion\":1,\"state\":\"busy\",\"operationId\":\"%s\",\"basename\":\"%s\",\"recoveryDirectory\":\"%s\"}\n",operation,quoted_name,bucket_name);return 0;}
 char context[8193],context_sum[65];int context_present=blob(bucket,"recovery-context.json",context,context_sum);if(context_present<0||((bucket_pin.st_mode&0777)==0500&&context_present!=1))return 1;
 DIR*d=fdopendir(dup(bucket));if(!d)return 1;struct dirent*entry;bool names_ok=true;while((entry=readdir(d)))if(strcmp(entry->d_name,".")&&strcmp(entry->d_name,"..")&&strcmp(entry->d_name,"prepared.json")&&strcmp(entry->d_name,"captured.json")&&strcmp(entry->d_name,"conflict.json")&&strcmp(entry->d_name,"complete.json")&&strcmp(entry->d_name,"draft")&&strcmp(entry->d_name,"captured")&&strcmp(entry->d_name,"operation.lock")&&strcmp(entry->d_name,"recovery-context.json"))names_ok=false;closedir(d);if(!names_ok)return 1;
 printf("{\"format\":\"tongzhou-preserved-inspection\",\"schemaVersion\":1,\"state\":\"observed\",\"operationId\":\"%s\",\"basename\":\"%s\",\"recoveryDirectory\":\"%s\",\"retired\":%s,\"recoveryContext\":",operation,quoted_name,bucket_name,(bucket_pin.st_mode&0777)==0500?"true":"false");if(context_present)fputs(context,stdout);else fputs("null",stdout);fputs(",\"contextSha256\":",stdout);if(context_present)printf("\"%s\"",context_sum);else fputs("null",stdout);fputs(",\"phases\":{",stdout);
 const char*names[]={"prepared.json","captured.json","conflict.json","complete.json"};char sums[4][65]={{0}};bool comma=false;for(int i=0;i<4;i++){char bytes[8193];int found=blob(bucket,names[i],bytes,sums[i]);if(found<0)return 1;if(!found)continue;if(comma)putchar(',');comma=true;printf("\"%s\":",names[i]);fputs(bytes,stdout);}
 fputs("},\"phaseHashes\":{",stdout);comma=false;for(int i=0;i<4;i++)if(sums[i][0]){if(comma)putchar(',');comma=true;printf("\"%s\":\"%s\"",names[i],sums[i]);}fputs("},\"capturedFile\":",stdout);if(!describe_file(bucket,"captured",false))return 1;fputs(",\"draftFile\":",stdout);if(!describe_file(bucket,"draft",false))return 1;fputs(",\"targetFile\":",stdout);struct stat final_bucket,final_lock;if(!describe_file(3,leaf,false)||!boundary_same()||fstat(bucket,&final_bucket)||!tm(bucket_pin.st_mtimespec,final_bucket.st_mtimespec)||!tm(bucket_pin.st_ctimespec,final_bucket.st_ctimespec)||fstatat(bucket,"operation.lock",&final_lock,AT_SYMLINK_NOFOLLOW)||!file_same(&lock_info,&final_lock))return 1;fputs("}\n",stdout);return fflush(stdout)?1:0;
}
static int preserve(int argc,char**argv){
 uint64_t pdev,pino,mode;if(argc!=10)return unknown("invalid-request");leaf=argv[1];operation=argv[2];expected=argv[3];draft_hash=argv[6];
 if(!name(leaf)||!uuid(operation)||(!hex(expected)&&strcmp(expected,"-"))||!digits(argv[8],&pdev)||!digits(argv[9],&pino))return unknown("invalid-request");
 if(strcmp(argv[4],"-")){if(!digits(argv[4],&mode)||mode>0777||(mode&0002))return unknown("invalid-mode");expected_mode=(unsigned)mode;check_mode=true;}
 if(!digits(argv[5],&mode)||mode>0777||(mode&0002))return unknown("invalid-mode");desired_mode=(unsigned)mode;
 has_draft=strcmp(draft_hash,"-")!=0;if(has_draft&&(!hex(draft_hash)||!digits(argv[7],&draft_bytes)||draft_bytes>LIMIT))return unknown("invalid-draft");if(!has_draft&&strcmp(argv[7],"-"))return unknown("invalid-draft");
 if(getuid()!=geteuid()||fstat(3,&parent_pin)||!directory_safe(&parent_pin)||(fcntl(3,F_GETFL)&O_ACCMODE)!=O_RDONLY||(uint64_t)parent_pin.st_dev!=pdev||(uint64_t)parent_pin.st_ino!=pino)return unknown("unsafe-parent");
 struct stat input;char check[65];if(has_draft&&(fstat(4,&input)||!file_safe(&input)||(input.st_mode&0777)!=(recovery_context[0]?recovery_input_mode:0600)||(fcntl(4,F_GETFL)&O_ACCMODE)!=O_RDONLY||(uint64_t)input.st_size!=draft_bytes||!sum_file(4,&input,check)||strcmp(check,draft_hash)))return unknown("unsafe-draft");
 snprintf(bucket_name,sizeof(bucket_name),".tongzhou-preserve-%s",operation);phase="prepare";
 if(mkdirat(3,bucket_name,0700))return unknown("recovery-exists-or-unavailable");created=true;bucket=openat(3,bucket_name,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);struct stat bs;
 if(bucket<0||fstat(bucket,&bs)||!directory_safe(&bs)||(bs.st_mode&0777)!=0700||bs.st_dev!=parent_pin.st_dev)return unknown("unsafe-recovery");bucket_pin=bs;
 operation_lock=openat(bucket,"operation.lock",O_RDWR|O_CREAT|O_EXCL|O_NOFOLLOW|O_CLOEXEC,0600);struct stat lock_info;if(operation_lock<0||fstat(operation_lock,&lock_info)||!file_safe(&lock_info)||(lock_info.st_mode&0777)!=0600||lock_info.st_size||flock(operation_lock,LOCK_EX|LOCK_NB)||fsync(operation_lock)||fsync(bucket)||fsync(3))return unknown("operation-lock-unproven");
 if(recovery_context[0]&&!store_context(bucket))return unknown("recovery-context-unproven");
 if(has_draft){draft=openat(bucket,"draft",O_RDWR|O_CREAT|O_EXCL|O_NOFOLLOW|O_CLOEXEC,0600);if(draft<0)return unknown("draft-create-failed");unsigned char data[65536];off_t at=0;while(at<(off_t)draft_bytes){size_t want=draft_bytes-(uint64_t)at;if(want>sizeof(data))want=sizeof(data);ssize_t n=pread(4,data,want,at);if(n<0&&errno==EINTR)continue;if(n<=0)return unknown("draft-read-failed");size_t done=0;while(done<(size_t)n){ssize_t w=write(draft,data+done,n-done);if(w<0&&errno==EINTR)continue;if(w<=0)return unknown("draft-write-failed");done+=w;}at+=n;}
  if(fsync(draft)||!sum_file(draft,&draft_pin,check)||strcmp(check,draft_hash)||!sum_file(4,&input,check)||strcmp(check,draft_hash))return unknown("draft-changed");
 }
 if(!checkpoint("prepared.json","prepared","draft-durable"))return unknown("prepare-sync-failed");
 phase="capture";if(!boundary_same())return unknown("parent-changed");
 if(renameatx_np(3,leaf,bucket,"captured",RENAME_EXCL)==0){has_capture=true;if(fstatat(bucket,"captured",&capture_pin,AT_SYMLINK_NOFOLLOW)||fsync(3)||fsync(bucket))return unknown("capture-sync-failed");captured=openat(bucket,"captured",O_RDONLY|O_NOFOLLOW|O_NONBLOCK|O_CLOEXEC);if(captured<0||!sum_file(captured,&capture_pin,captured_hash))return conflict("captured-type-or-identity-changed");}
 else if(errno!=ENOENT)return unknown("capture-unproven");
 if(!checkpoint("captured.json","captured","capture-durable"))return unknown("capture-checkpoint-failed");
 if(!strcmp(expected,"-")?has_capture:(!has_capture||strcmp(expected,captured_hash)||(check_mode&&(capture_pin.st_mode&0777)!=expected_mode)))return conflict("expected-file-changed");
 phase="publish";if(!boundary_same())return unknown("parent-changed");
 if(has_draft){struct stat now;if(fstat(draft,&now)||!file_same(&draft_pin,&now)||!sum_file(draft,&draft_pin,check)||strcmp(check,draft_hash))return conflict("draft-changed");if(fchmod(draft,desired_mode)||fsync(draft))return unknown("draft-mode-sync-failed");
  if(renameatx_np(bucket,"draft",3,leaf,RENAME_EXCL)){if(errno==EEXIST)return conflict("new-occupant-retained");return unknown("publish-unproven");}published=true;
 }else{struct stat now;if(fstatat(3,leaf,&now,AT_SYMLINK_NOFOLLOW)==0)return conflict("new-occupant-retained");if(errno!=ENOENT)return unknown("deletion-unproven");}
 if(fsync(3)||fsync(bucket)||!boundary_same())return unknown("publish-sync-failed");
 if(has_draft){struct stat fdinfo,pathinfo;if(fstat(draft,&fdinfo)||fstatat(3,leaf,&pathinfo,AT_SYMLINK_NOFOLLOW)||!file_same(&fdinfo,&pathinfo)||!sum_file(draft,&draft_pin,check)||strcmp(check,draft_hash)||(pathinfo.st_mode&0777)!=desired_mode)return unknown("published-identity-changed");}
 if(recovery_context[0]&&has_draft){struct stat source;char source_sum[65];if(!sum_file(4,&source,source_sum)||strcmp(source_sum,draft_hash)||source.st_dev!=recovery_source_pin.st_dev||source.st_ino!=recovery_source_pin.st_ino||(source.st_mode&0777)!=recovery_input_mode)return unknown("recovery-source-changed");}
 phase="complete";if(!checkpoint("complete.json","applied",has_draft?"published":"deleted"))return unknown("complete-sync-failed");return finish("applied",has_draft?"published":"deleted",0);
}
static int recovery_error(const char*code,int lock,int dir){if(lock>=0)close(lock);if(dir>=0)close(dir);printf("{\"state\":\"unknown\",\"code\":\"%s\"}\n",code);return 1;}
static bool directory_at_same(int dir,const char*path,struct stat*pin){struct stat fd,path_info;return !fstat(dir,&fd)&&!fstatat(3,path,&path_info,AT_SYMLINK_NOFOLLOW)&&dir_same(pin,&fd)&&dir_same(pin,&path_info)&&parent_same();}
/* Recovery is a NEW preservation transaction, never a resumed old apply.
 * The old private bucket is permanently read-only, fencing even a C54 child
 * paused before mkdir/flock. Actual originals and retained inodes keep mode. */
static int recover_file(int argc,char**argv){
 uint64_t dev,ino,mode;int old=-1,lock=-1,source=-1,current=-1;char old_name[80],new_name[80],current_sum[65],source_sum[65],phase_sums[4][65]={{0}},phase_bytes[8193],existing_context[8193],existing_sum[65];
 if(argc!=14||!name(argv[2])||!uuid(argv[3])||!uuid(argv[4])||!strcmp(argv[3],argv[4])||(!hex(argv[5])&&strcmp(argv[5],"-"))||(!hex(argv[6])&&strcmp(argv[6],"-"))||!digits(argv[7],&mode)||mode>0777||(mode&0002)||!digits(argv[8],&dev)||!digits(argv[9],&ino))return recovery_error("invalid-recovery",-1,-1);
 if(getuid()!=geteuid()||fstat(3,&parent_pin)||!directory_safe(&parent_pin)||(fcntl(3,F_GETFL)&O_ACCMODE)!=O_RDONLY||(uint64_t)parent_pin.st_dev!=dev||(uint64_t)parent_pin.st_ino!=ino)return recovery_error("unsafe-recovery-parent",-1,-1);
 /* The inherited draft slot may be closed for recovery. Reserve it before
  * opening the source bucket: later dup2(source,4) must never replace that
  * bucket or its flock descriptor. No target pathname is opened here. */
 if(dup2(3,4)!=4)return recovery_error("recovery-draft-slot-unavailable",-1,-1);
 snprintf(old_name,sizeof(old_name),".tongzhou-preserve-%s",argv[3]);snprintf(new_name,sizeof(new_name),".tongzhou-preserve-%s",argv[4]);struct stat old_pin,path_info;
 if(mkdirat(3,old_name,0700)&&errno!=EEXIST)return recovery_error("source-reservation-unproven",-1,-1);
 old=openat(3,old_name,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);if(old<0||fstat(old,&old_pin)||!directory_safe(&old_pin)||(old_pin.st_mode&0777)!=0700||!directory_at_same(old,old_name,&old_pin))return recovery_error("source-already-sealed-or-unsafe",-1,old);
 lock=openat(old,"operation.lock",O_RDWR|O_CREAT|O_EXCL|O_NOFOLLOW|O_CLOEXEC,0600);if(lock<0&&errno==EEXIST)lock=openat(old,"operation.lock",O_RDONLY|O_NOFOLLOW|O_NONBLOCK|O_CLOEXEC);struct stat lock_pin;
 if(lock<0||fstat(lock,&lock_pin)||!file_safe(&lock_pin)||(lock_pin.st_mode&0777)!=0600||lock_pin.st_size||fstatat(old,"operation.lock",&path_info,AT_SYMLINK_NOFOLLOW)||!file_same(&lock_pin,&path_info)||flock(lock,LOCK_EX|LOCK_NB))return recovery_error("source-active-or-lock-unproven",lock,old);
 if(blob(old,"recovery-context.json",existing_context,existing_sum)!=0)return recovery_error("source-is-a-recovery-or-already-resolving",lock,old);
 const char*names[]={"prepared.json","captured.json","conflict.json","complete.json"};bool approved=true;
 for(int i=0;i<4;i++){int found=blob(old,names[i],phase_bytes,phase_sums[i]);if(found<0)return recovery_error("source-phase-unsafe",lock,old);if(found?strcmp(phase_sums[i],argv[10+i]):strcmp(argv[10+i],"-"))approved=false;}
 struct stat captured_info;char captured_sum[65]={0};bool captured_present=fstatat(old,"captured",&captured_info,AT_SYMLINK_NOFOLLOW)==0;if(!captured_present&&errno!=ENOENT)return recovery_error("source-capture-unavailable",lock,old);
 if(captured_present){source=openat(old,"captured",O_RDONLY|O_NOFOLLOW|O_NONBLOCK|O_CLOEXEC);if(source<0||!sum_file(source,&captured_info,captured_sum))return recovery_error("source-capture-unsafe",lock,old);}
 char before_json[68],after_json[68],hash_json[4][68];if(!strcmp(argv[5],"-"))strcpy(before_json,"null");else snprintf(before_json,sizeof(before_json),"\"%s\"",argv[5]);if(!strcmp(argv[6],"-"))strcpy(after_json,"null");else snprintf(after_json,sizeof(after_json),"\"%s\"",argv[6]);for(int i=0;i<4;i++){if(phase_sums[i][0])snprintf(hash_json[i],sizeof(hash_json[i]),"\"%s\"",phase_sums[i]);else strcpy(hash_json[i],"null");}
 char captured_json[320];if(captured_present)snprintf(captured_json,sizeof(captured_json),"{\"dev\":\"%ju\",\"ino\":\"%ju\",\"size\":%jd,\"mode\":%u,\"sha256\":\"%s\"}",(uintmax_t)captured_info.st_dev,(uintmax_t)captured_info.st_ino,(intmax_t)captured_info.st_size,captured_info.st_mode&07777,captured_sum);else strcpy(captured_json,"null");
 int n=snprintf(recovery_context,sizeof(recovery_context),"{\"format\":\"tongzhou-preservation-recovery\",\"schemaVersion\":1,\"originalOperationId\":\"%s\",\"recoveryOperationId\":\"%s\",\"basename\":\"%s\",\"expectedBeforeSha256\":%s,\"expectedAfterSha256\":%s,\"expectedMode\":%" PRIu64 ",\"parent\":{\"dev\":\"%ju\",\"ino\":\"%ju\"},\"phaseHashes\":{\"prepared.json\":%s,\"captured.json\":%s,\"conflict.json\":%s,\"complete.json\":%s},\"capturedIdentity\":%s}\n",argv[3],argv[4],quoted_name,before_json,after_json,mode,(uintmax_t)parent_pin.st_dev,(uintmax_t)parent_pin.st_ino,hash_json[0],hash_json[1],hash_json[2],hash_json[3],captured_json);
 if(n<=0||(size_t)n>=sizeof(recovery_context)||!directory_at_same(old,old_name,&old_pin)||!store_context(old)||!directory_at_same(old,old_name,&old_pin)||fchmod(old,0500)||fsync(old)||fsync(3)||fstat(old,&old_pin)||!directory_at_same(old,old_name,&old_pin))return recovery_error("source-seal-unproven",lock,old);
 /* Permanent 0500 is intentional. C54 boundary_same captured 0700, so an
  * old child acquiring its pre-opened lock later cannot reach capture. */
 if(!approved)return recovery_error("source-logs-changed-source-sealed",lock,old);
 if(captured_present&&(!strcmp(argv[5],"-")||strcmp(captured_sum,argv[5])||(captured_info.st_mode&0777)!=mode))return recovery_error("source-capture-changed-source-sealed",lock,old);
 bool exists=fstatat(3,argv[2],&path_info,AT_SYMLINK_NOFOLLOW)==0;if(!exists&&errno!=ENOENT)return recovery_error("target-unavailable-source-sealed",lock,old);
 if(exists){current=openat(3,argv[2],O_RDONLY|O_NOFOLLOW|O_NONBLOCK|O_CLOEXEC);struct stat current_pin;if(current<0||!sum_file(current,&current_pin,current_sum)||(current_pin.st_mode&0777)!=mode||(strcmp(current_sum,argv[5])&&strcmp(current_sum,argv[6])))return recovery_error("target-changed-source-sealed",lock,old);}
 bool needs_draft=strcmp(argv[5],"-")!=0;
 if(needs_draft&&!captured_present){if(!exists||strcmp(current_sum,argv[5]))return recovery_error("approved-before-unavailable-source-sealed",lock,old);source=current;current=-1;}
 if(needs_draft){if(!sum_file(source,&recovery_source_pin,source_sum)||strcmp(source_sum,argv[5])||(recovery_source_pin.st_mode&0777)!=mode||dup2(source,4)<0)return recovery_error("recovery-input-changed",lock,old);}
 if(current>=0)close(current);if(source>=0&&source!=4)close(source);
 /* The new target has never been entered; preserve() still requires EXCL.
  * Keep the source flock through every new mutation and all final checks. */
 bucket=-1;operation_lock=-1;captured=-1;draft=-1;created=false;has_capture=false;published=false;restored=false;captured_hash[0]=0;check_mode=false;expected_mode=0;recovery_input_mode=(unsigned)mode;
 char mode_arg[24],size_arg[32];snprintf(mode_arg,sizeof(mode_arg),"%" PRIu64,mode);snprintf(size_arg,sizeof(size_arg),"%jd",needs_draft?(intmax_t)recovery_source_pin.st_size:0);
 char*args[]={argv[0],argv[2],argv[4],exists?current_sum:"-",exists?mode_arg:"-",mode_arg,needs_draft?argv[5]:"-",needs_draft?size_arg:"-",argv[8],argv[9]};
 int result=preserve(10,args);bool stable=directory_at_same(old,old_name,&old_pin);close(lock);close(old);return stable?result:1;
}
int main(int argc,char**argv){if(argc==6&&!strcmp(argv[1],"inspect"))return inspect(argc,argv);if(argc==14&&!strcmp(argv[1],"recover"))return recover_file(argc,argv);return preserve(argc,argv);}
