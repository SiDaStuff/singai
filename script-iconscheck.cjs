const fs = require('fs');
const dir = 'node_modules/lucide-react/dist/esm/icons/';
const names = ['Apple','AlertCircle','AlertTriangle','Archive','ArchiveRestore','ArrowLeft','ArrowUp','Ban','BrainCircuit','Camera','Check','CheckCircle2','ChevronDown','ChevronLeft','ChevronRight','ChevronUp','Circle','Clapperboard','Copy','Cpu','Download','Equal','ExternalLink','Eye','FileCode2','FileJson','FileText','FolderOpen','Image','LifeBuoy','Link2','ListChecks','Loader2','LogOut','Menu','MessageSquarePlus','Mic','Monitor','Moon','Package','Paperclip','PauseCircle','Pencil','Pin','PinOff','Plus','RefreshCw','Save','Search','Send','Settings','Shield','ShieldCheck','Smartphone','Sparkles','Square','Sun','ThumbsDown','ThumbsUp','Trash2','User','UserCheck','X','XCircle','Zap','ZoomIn','ZoomOut'];
const kebab = (n) => n.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
for (const n of names) {
  const k = kebab(n);
  const f = dir + k + '.mjs';
  console.log(n, k, fs.existsSync(f) ? 'OK' : 'MISS');
}