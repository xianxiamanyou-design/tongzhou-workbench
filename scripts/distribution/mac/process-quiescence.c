/* Metadata-only Mac observer. Primary API contract: the installed Apple SDK's
 * usr/include/libproc.h and usr/include/sys/proc_info.h (macOS 10.5+ APIs).
 * Never reads argv, environment, file contents, sockets, or process memory;
 * never sends signals. Paths are compared inside this helper, not printed.
 * Compile at publication, pin the result; an end-user compiler is not a gate. */
#include <errno.h>
#include <inttypes.h>
#include <libproc.h>
#include <limits.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/proc.h>
#include <sys/proc_info.h>
#include <sys/stat.h>
#include <sys/sysctl.h>
#include <unistd.h>

#define MAX_BINDINGS 24
#define MAX_PIDS 8192
#define MAX_FDS 4096
typedef struct { const char *path; uint64_t dev, ino; } binding;
typedef struct {
  int pid; struct proc_bsdinfo identity;
  bool complete, stable, fd_complete;
  const char *kernel_state, *identity_source;
  bool roots[MAX_BINDINGS], runtimes[MAX_BINDINGS], fd_roots[MAX_BINDINGS];
} observed;
static binding roots[MAX_BINDINGS], runtimes[MAX_BINDINGS];
static size_t root_count, runtime_count;

static bool decimal(const char *value, uint64_t *out) {
  if (!value || !*value || (*value == '0' && value[1])) return false;
  for (const char *at=value; *at; ++at) if (*at<'0' || *at>'9') return false;
  errno=0; char *end=NULL; unsigned long long n=strtoull(value,&end,10);
  if (errno || !end || *end) return false;
  *out=(uint64_t)n; return true;
}
static bool path_ok(const char *path) {
  size_t n=strlen(path); if (n<2 || n>=MAXPATHLEN || path[0]!='/' || path[n-1]=='/') return false;
  for (size_t i=0;i<n;++i) if ((unsigned char)path[i]<32 || (unsigned char)path[i]==127) return false;
  return true;
}
static bool nested(const char *root, const char *path) {
  size_t n=strlen(root); return !strncmp(root,path,n) && (path[n]=='\0' || path[n]=='/');
}
static bool identity_equal(const struct proc_bsdinfo *a,const struct proc_bsdinfo *b) {
  return a->pbi_pid==b->pbi_pid && a->pbi_ppid==b->pbi_ppid && a->pbi_pgid==b->pbi_pgid &&
    a->pbi_uid==b->pbi_uid && a->pbi_ruid==b->pbi_ruid &&
    a->pbi_start_tvsec==b->pbi_start_tvsec && a->pbi_start_tvusec==b->pbi_start_tvusec;
}
static bool bsd(int pid,struct proc_bsdinfo *value) {
  memset(value,0,sizeof(*value));
  return pid>0 && proc_pidinfo(pid,PROC_PIDTBSDINFO,0,value,(int)sizeof(*value))==(int)sizeof(*value) && value->pbi_pid==(uint32_t)pid;
}
static bool same_owner(const struct proc_bsdinfo *value,uid_t owner) {
  return value->pbi_uid==owner || value->pbi_ruid==owner;
}
static bool birth_valid(const struct proc_bsdinfo *value) {
  return value->pbi_start_tvsec>0 && value->pbi_start_tvusec<1000000;
}
/* libproc may return ESRCH for an unreaped zombie. Only the exact kernel
 * KERN_PROC_PID result may establish that state; an error never means exited.
 * This fixed-size read does not request process memory, argv or environment. */
static bool sysctl_zombie(int pid,uid_t owner,struct proc_bsdinfo *value) {
  struct kinfo_proc kernel; memset(&kernel,0,sizeof(kernel));
  size_t bytes=sizeof(kernel); int mib[4]={CTL_KERN,KERN_PROC,KERN_PROC_PID,pid};
  if(pid<=0 || sysctl(mib,4,&kernel,&bytes,NULL,0)!=0 || bytes!=sizeof(kernel) ||
    kernel.kp_proc.p_pid!=pid || kernel.kp_proc.p_stat!=SZOMB ||
    (kernel.kp_eproc.e_ucred.cr_uid!=owner && kernel.kp_eproc.e_pcred.p_ruid!=owner) ||
    kernel.kp_proc.p_starttime.tv_sec<=0 || kernel.kp_proc.p_starttime.tv_usec<0 ||
    kernel.kp_proc.p_starttime.tv_usec>=1000000 || kernel.kp_eproc.e_ppid<0 || kernel.kp_eproc.e_pgid<0) return false;
  memset(value,0,sizeof(*value));
  value->pbi_pid=(uint32_t)pid; value->pbi_ppid=(uint32_t)kernel.kp_eproc.e_ppid;
  value->pbi_pgid=(uint32_t)kernel.kp_eproc.e_pgid; value->pbi_status=SZOMB;
  value->pbi_uid=kernel.kp_eproc.e_ucred.cr_uid; value->pbi_ruid=kernel.kp_eproc.e_pcred.p_ruid;
  value->pbi_start_tvsec=(uint64_t)kernel.kp_proc.p_starttime.tv_sec;
  value->pbi_start_tvusec=(uint64_t)kernel.kp_proc.p_starttime.tv_usec;
  return birth_valid(value);
}
static void match_roots(const char *path,uint64_t dev,uint64_t ino,bool *hits) {
  for(size_t i=0;i<root_count;++i) if(nested(roots[i].path,path) || (roots[i].dev==dev && roots[i].ino==ino)) hits[i]=true;
}
static bool any(const bool *items,size_t n) { for(size_t i=0;i<n;++i) if(items[i])return true; return false; }
static void fd_matches(observed *item) {
  struct proc_fdinfo *fds=calloc(MAX_FDS,sizeof(*fds));
  if(!fds) { item->fd_complete=false; return; }
  int bytes=proc_pidinfo(item->pid,PROC_PIDLISTFDS,0,fds,(int)(MAX_FDS*sizeof(*fds)));
  if(bytes<=0 || bytes%(int)sizeof(*fds) || bytes>=(int)(MAX_FDS*sizeof(*fds))) { item->fd_complete=false; free(fds); return; }
  for(int i=0;i<bytes/(int)sizeof(*fds);++i) if(fds[i].proc_fdtype==PROX_FDTYPE_VNODE) {
    struct vnode_fdinfowithpath info; memset(&info,0,sizeof(info));
    int n=proc_pidfdinfo(item->pid,fds[i].proc_fd,PROC_PIDFDVNODEPATHINFO,&info,(int)sizeof(info));
    if(n!=(int)sizeof(info) || !memchr(info.pvip.vip_path,0,sizeof(info.pvip.vip_path))) { item->fd_complete=false; continue; }
    match_roots(info.pvip.vip_path,info.pvip.vip_vi.vi_stat.vst_dev,info.pvip.vip_vi.vi_stat.vst_ino,item->fd_roots);
  }
  free(fds);
}
static observed inspect(int pid,uid_t owner) {
  observed item; memset(&item,0,sizeof(item)); item.pid=pid;
  item.kernel_state="unknown"; item.identity_source="unavailable";
  if(!bsd(pid,&item.identity)) {
    struct proc_bsdinfo before,after;
    if(sysctl_zombie(pid,owner,&before) && sysctl_zombie(pid,owner,&after) && identity_equal(&before,&after)) {
      item.identity=before; item.stable=true;
      item.kernel_state="zombie"; item.identity_source="sysctl-zombie";
      /* Deliberately no executable, cwd or FD completeness claim. */
    }
    return item;
  }
  if(!same_owner(&item.identity,owner) || !birth_valid(&item.identity) || item.identity.pbi_status==SZOMB) return item;
  /* Sleeping/stopped/otherwise nonterminal processes remain live: none of
   * those kernel states proves they cannot resume executing the old program. */
  item.kernel_state="live"; item.identity_source="libproc"; item.fd_complete=true;
  char executable[PROC_PIDPATHINFO_MAXSIZE]; memset(executable,0,sizeof(executable));
  int path_bytes=proc_pidpath(pid,executable,(uint32_t)sizeof(executable));
  struct proc_vnodepathinfo paths; memset(&paths,0,sizeof(paths));
  int cwd_bytes=proc_pidinfo(pid,PROC_PIDVNODEPATHINFO,0,&paths,(int)sizeof(paths));
  struct stat executable_stat; memset(&executable_stat,0,sizeof(executable_stat));
  bool exe_ok=path_bytes>0 && memchr(executable,0,sizeof(executable)) && stat(executable,&executable_stat)==0;
  bool cwd_ok=cwd_bytes==(int)sizeof(paths) && memchr(paths.pvi_cdir.vip_path,0,sizeof(paths.pvi_cdir.vip_path));
  if(exe_ok) {
    match_roots(executable,(uint64_t)executable_stat.st_dev,executable_stat.st_ino,item.roots);
    for(size_t i=0;i<runtime_count;++i) if(!strcmp(runtimes[i].path,executable) ||
      (runtimes[i].dev==(uint64_t)executable_stat.st_dev && runtimes[i].ino==executable_stat.st_ino)) item.runtimes[i]=true;
  }
  if(cwd_ok) match_roots(paths.pvi_cdir.vip_path,paths.pvi_cdir.vip_vi.vi_stat.vst_dev,paths.pvi_cdir.vip_vi.vi_stat.vst_ino,item.roots);
  /* FD metadata is necessary only for an already identified supported runtime.
   * The current checker and observer do not need their own FD enumeration. */
  if(pid!=getpid() && pid!=getppid() && any(item.runtimes,runtime_count)) fd_matches(&item);
  /* start time alone does not change on exec/chdir. Re-read both executable
   * and cwd before accepting this metadata interval as stable. */
  char executable_after[PROC_PIDPATHINFO_MAXSIZE];memset(executable_after,0,sizeof(executable_after));
  struct proc_vnodepathinfo paths_after;memset(&paths_after,0,sizeof(paths_after));
  bool exe_stable=exe_ok && proc_pidpath(pid,executable_after,(uint32_t)sizeof(executable_after))>0 &&
    memchr(executable_after,0,sizeof(executable_after)) && !strcmp(executable,executable_after);
  bool cwd_stable=cwd_ok && proc_pidinfo(pid,PROC_PIDVNODEPATHINFO,0,&paths_after,(int)sizeof(paths_after))==(int)sizeof(paths_after) &&
    memchr(paths_after.pvi_cdir.vip_path,0,sizeof(paths_after.pvi_cdir.vip_path)) &&
    !strcmp(paths.pvi_cdir.vip_path,paths_after.pvi_cdir.vip_path) &&
    paths.pvi_cdir.vip_vi.vi_stat.vst_dev==paths_after.pvi_cdir.vip_vi.vi_stat.vst_dev &&
    paths.pvi_cdir.vip_vi.vi_stat.vst_ino==paths_after.pvi_cdir.vip_vi.vi_stat.vst_ino;
  struct proc_bsdinfo after; item.stable=exe_stable && cwd_stable && bsd(pid,&after) &&
    same_owner(&after,owner) && birth_valid(&after) && after.pbi_status!=SZOMB && identity_equal(&item.identity,&after);
  item.complete=exe_ok && cwd_ok && item.stable;
  return item;
}
static int compare_pid(const void *a,const void *b) { int x=*(const int *)a,y=*(const int *)b;return (x>y)-(x<y); }
static void hits(const bool *items,size_t n) { putchar('[');bool comma=false;for(size_t i=0;i<n;++i)if(items[i]){printf("%s%zu",comma?",":"",i);comma=true;}putchar(']'); }
static void print_observed(const observed *item) {
  const struct proc_bsdinfo *p=&item->identity;
  printf("{\"pid\":%d,\"ppid\":%u,\"pgid\":%u,\"uid\":%u,\"ruid\":%u,\"startSeconds\":\"%" PRIu64 "\",\"startMicros\":%" PRIu64 ",\"metadataComplete\":%s,\"identityStable\":%s,\"fdComplete\":%s,\"kernelState\":\"%s\",\"identitySource\":\"%s\",\"rootHits\":",
    item->pid,p->pbi_ppid,p->pbi_pgid,p->pbi_uid,p->pbi_ruid,p->pbi_start_tvsec,p->pbi_start_tvusec,
    item->complete?"true":"false",item->stable?"true":"false",item->fd_complete?"true":"false",item->kernel_state,item->identity_source);
  hits(item->roots,root_count);fputs(",\"runtimeHits\":",stdout);hits(item->runtimes,runtime_count);
  fputs(",\"fdRootHits\":",stdout);hits(item->fd_roots,root_count);putchar('}');
}
static void snapshot(uid_t owner) {
  int *ids=calloc(MAX_PIDS*2,sizeof(*ids)); bool complete=ids!=NULL;size_t count=0;
  if(ids) for(int i=0;i<2;++i) {
    int bytes=proc_listpids(i?PROC_RUID_ONLY:PROC_UID_ONLY,owner,ids+count,(int)(MAX_PIDS*sizeof(*ids)));
    if(bytes<=0 || bytes%(int)sizeof(*ids) || bytes>=(int)(MAX_PIDS*sizeof(*ids))) { complete=false; continue; }
    count+=(size_t)bytes/sizeof(*ids);
  }
  if(ids) qsort(ids,count,sizeof(*ids),compare_pid);
  printf("{\"enumerationComplete\":%s,\"processes\":[",complete?"true":"false");bool comma=false;
  for(size_t i=0;i<count;++i) if(ids[i]>0 && (!i || ids[i]!=ids[i-1])) {
    observed item=inspect(ids[i],owner);if(comma)putchar(',');print_observed(&item);comma=true;
  }
  fputs("]}",stdout);free(ids);
}
int main(int argc,char **argv) {
  if(getuid()!=geteuid()) return 64;
  for(int i=1;i<argc;i+=4) {
    if(i+3>=argc || (!strcmp(argv[i],"--root")?root_count:!strcmp(argv[i],"--runtime")?runtime_count:MAX_BINDINGS)>=MAX_BINDINGS || !path_ok(argv[i+1])) return 64;
    bool root=!strcmp(argv[i],"--root"); if(!root && strcmp(argv[i],"--runtime"))return 64;
    binding *next=root?&roots[root_count++]:&runtimes[runtime_count++];next->path=argv[i+1];
    if(!decimal(argv[i+2],&next->dev) || !decimal(argv[i+3],&next->ino) || !next->ino) return 64;
  }
  if(!root_count || !runtime_count) return 64;
  printf("{\"format\":\"tongzhou-mac-process-metadata\",\"schemaVersion\":2,\"ownerUid\":%u,\"observerPid\":%d,\"checkerPid\":%d,\"rootCount\":%zu,\"runtimeCount\":%zu,\"samples\":[",getuid(),getpid(),getppid(),root_count,runtime_count);
  snapshot(getuid());putchar(',');snapshot(getuid());fputs("]}\n",stdout);
  return ferror(stdout)?74:0;
}
