import json, os, sys, time
from pathlib import Path
def sample():
 before=time.monotonic_ns()
 wall=time.time_ns()
 after=time.monotonic_ns()
 pressure={k:float(Path(f'/proc/pressure/{k}').read_text().splitlines()[0].split()[1].split('=')[1]) for k in ('cpu','io','memory')}
 memory=int(next(l.split()[1] for l in Path('/proc/meminfo').read_text().splitlines() if l.startswith('MemAvailable:')))
 return dict(before=before,wall=wall,after=after,pressure=pressure,memory_kib=memory,load1=os.getloadavg()[0],affinity=len(os.sched_getaffinity(0)))
def check(current, previous):
 failures=[]
 if current['after']-current['before']>50_000_000: failures.append('bracket > 50ms')
 if previous:
  current['gap']=current['before']-previous['before']
  wall_delta=current['wall']-previous['wall']
  bounds=(wall_delta-current['after']+previous['before'],wall_delta-current['before']+previous['after'])
  current['offset_delta_bounds']=bounds
  if current['gap']>5_000_000_000: failures.append('gap > 5s')
  if bounds[0] < -100_000_000 or bounds[1] > 100_000_000: failures.append('offset delta bounds outside +/-100ms')
 if current['load1']>current['affinity']: failures.append('load1 > affinity CPUs')
 if current['memory_kib']<2*1024*1024: failures.append('available memory < 2GiB')
 for key, limit in [('cpu',20),('io',10),('memory',1)]:
  if current['pressure'][key]>limit: failures.append(f'{key} PSI some avg10 > {limit}%')
 return failures
def main():
 start=time.monotonic_ns()
 previous=None
 count=0
 with open(sys.argv[1], 'x', buffering=1) as log:
  while True:
   current=sample()
   failures=check(current,previous)
   count+=1
   elapsed=(current['after']-start)/1e9
   print(json.dumps(dict(current, failures=failures, elapsed=elapsed)),file=log)
   if failures or elapsed>180:
    print(f'VAL-R5 FAIL samples={count} elapsed={elapsed:.6f}s failures={failures or ["window > 180s"]}')
    print(json.dumps(current))
    return 1
   if elapsed>=165:
    print(f'VAL-R5 {"PASS" if count>=75 else "FAIL"} samples={count} elapsed={elapsed:.6f}s')
    return int(count<75)
   previous=current
   time.sleep(min(2,max(0,165-(time.monotonic_ns()-start)/1e9)))
if __name__=='__main__':
 sys.exit(main())
