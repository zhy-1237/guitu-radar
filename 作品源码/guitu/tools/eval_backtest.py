"""Replay the recorded one-click demo route minute-by-minute against frozen risk.py."""
from __future__ import annotations
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import amap
import risk

OUT = ROOT / "data" / "eval" / "backtest_1206.json"
BJT = timezone(timedelta(hours=8))
START = datetime(2026, 12, 6, 17, 33, tzinfo=BJT)
SPEED_MPM = 100.0


def route_points(scene, path):
    return [scene.xy(scene.home), *[scene.xy(p) for p in path]]


def at_distance(points, target):
    lengths = [0.0]
    for a, b in zip(points, points[1:]):
        lengths.append(lengths[-1] + ((b[0]-a[0])**2 + (b[1]-a[1])**2)**0.5)
    if target >= lengths[-1]:
        return points[-1]
    for i in range(1, len(lengths)):
        if lengths[i] >= target:
            f = (target-lengths[i-1]) / max(0.001, lengths[i]-lengths[i-1])
            a,b=points[i-1],points[i]
            return (a[0]+f*(b[0]-a[0]),a[1]+f*(b[1]-a[1]))
    return points[-1]


def as_location(scene, xy):
    return amap.fmt(scene.lon + xy[0]/scene.east, scene.lat + xy[1]/scene.north)


def evaluate(scene, name, locations, weather, start=START):
    trail=[]; rows=[]; first_wri=None; first_hard=None; peak=0; peak_minute=0
    outside_start=None
    for minute, loc in enumerate(locations):
        ts=(start+timedelta(minutes=minute)).timestamp()
        d=amap.dist(scene.home, loc); inside=d <= scene.meta['radius']
        if not inside and outside_start is None: outside_start=ts
        if inside: outside_start=None
        trail.append({'location':loc,'ts':ts})
        motion=risk.motion(trail, scene.home, ts)
        anchors=risk.predict_anchors(loc,motion.get('heading'),scene.anchors)
        top=anchors[0] if anchors else None
        assessed=risk.assess(distance_m=d,radius=scene.meta['radius'],inside=inside,
            outside_s=max(0,ts-outside_start) if outside_start else 0,
            motion_info=motion,now=ts,weather=weather,battery=100,top_anchor=top)
        if assessed['score']>peak: peak,peak_minute=assessed['score'],minute
        if assessed['score']>=60 and first_wri is None: first_wri=minute
        if assessed['hard_rule'] and first_hard is None: first_hard=minute
        rows.append({'minute':minute,'time':(start+timedelta(minutes=minute)).strftime('%Y-%m-%d %H:%M'),
          'location':loc,'distance_m':round(d),'wri':assessed['score'],
          'top_factors':[{'name':f['name'],'points':f['points']} for f in sorted(assessed['factors'],key=lambda x:-x['points'])[:3] if f['points']>0],
          'hard_rule':assessed['hard_rule'],'escalate':assessed['escalate']})
    triggers=[]
    if first_wri is not None: triggers.append(('WRI',first_wri))
    if first_hard is not None: triggers.append(('硬规则',first_hard))
    first=min((m for _,m in triggers),default=None)
    return {'name':name,'upgraded': first is not None,
      'triggered_by':'+'.join(k for k,m in triggers if m==first) if first is not None else None,
      'trigger_minute':first,'trigger_time':(start+timedelta(minutes=first)).strftime('%Y-%m-%d %H:%M') if first is not None else None,
      'wri_peak':peak,'wri_peak_minute':peak_minute,
      'first_wri_ge_60_minute':first_wri,'first_wri_ge_60_time':(start+timedelta(minutes=first_wri)).strftime('%Y-%m-%d %H:%M') if first_wri is not None else None,
      'first_hard_rule_minute':first_hard,'first_hard_rule_time':(start+timedelta(minutes=first_hard)).strftime('%Y-%m-%d %H:%M') if first_hard is not None else None,
      'minutes_difference_wri_minus_hard':first_wri-first_hard if first_wri is not None and first_hard is not None else None,
      'minute_rows':rows}


def run():
    snapshot=amap.snapshot(); scene=type('Scene',(),{})()
    scene.meta=snapshot['meta']; scene.home=scene.meta['home']; scene.lon,scene.lat=amap.point(scene.home)
    import math
    scene.east=111320*math.cos(math.radians(scene.lat)); scene.north=110540
    scene.anchors=scene.meta['anchors']; scene.xy=lambda p: ((amap.point(p)[0]-scene.lon)*scene.east,(amap.point(p)[1]-scene.lat)*scene.north)
    path=scene.meta['sim_path']; pts=route_points(scene,path)
    total=sum(((b[0]-a[0])**2+(b[1]-a[1])**2)**0.5 for a,b in zip(pts,pts[1:]))
    original=[scene.home]
    for m in range(1,int(total/SPEED_MPM)+1): original.append(as_location(scene,at_distance(pts,m*SPEED_MPM)))
    original_weather=snapshot['weather']['data']
    base=evaluate(scene,'原演示剧本轨迹（12-06 录制路线）',original,original_weather)
    # Same motion replay with a neutral sunny midday context; hard rule is geometry-only.
    sunny={'weather':'晴','temperature':'20'}
    noon=START.replace(hour=12,minute=0)
    sunny_result=evaluate(scene,'晴天中午反事实（派生/合成）',original,sunny,noon)
    # Synthetic local outing: leave to 1.15x radius, stay there for 20 min, then return.
    radial=[]
    outward=[scene.home]
    direction=pts[-1]
    mag=(direction[0]**2+direction[1]**2)**0.5
    ux,uy=direction[0]/mag,direction[1]/mag
    for m in range(1, int(scene.meta['radius']*1.15/SPEED_MPM)+1): outward.append(as_location(scene,(ux*m*SPEED_MPM,uy*m*SPEED_MPM)))
    radial.extend(outward); radial.extend([outward[-1]]*20)
    for m in range(len(outward)-2,-1,-1): radial.append(outward[m])
    near=evaluate(scene,'离家近反事实：1.15倍半径停留20分钟后返回（派生/合成）',radial,original_weather)
    # Synthetic turnback at ~300 m; approach home at the same nominal walking speed.
    turn=[scene.home]
    for m in range(1, int((scene.meta['radius']+300)/SPEED_MPM)+1): turn.append(as_location(scene,(ux*m*SPEED_MPM,uy*m*SPEED_MPM)))
    for m in range(int((scene.meta['radius']+300)/SPEED_MPM)-1,-1,-1): turn.append(as_location(scene,(ux*m*SPEED_MPM,uy*m*SPEED_MPM)))
    back=evaluate(scene,'越过安全区约300米后掉头反事实（派生/合成）',turn,original_weather)
    for item in (sunny_result, near, back): item['origin'] = 'derived/synthetic'
    return {'version':1,'generated_by':'tools/eval_backtest.py','risk_model':'risk.py（冻结；WRI-2.0）',
      'replay_granularity':'1分钟','fixed_start_time':START.isoformat(),
      'source':{'route':'demo_snapshot.json meta.sim_path；一键演示固定演示剧本路线，不是真机录制轨迹','map_data':'demo_snapshot.json 中 2026-12-06 录制的高德数据','weather':original_weather},
      'assumptions':{'walking_speed_m_per_minute':SPEED_MPM,'battery_percent':100,'hard_rule':'距家≥2倍安全半径且已在安全区外','top_factors':'当分钟 WRI 因子得分前三（正分）'},
      'original':base,'counterfactuals':[sunny_result,near,back]}

if __name__=='__main__':
    OUT.parent.mkdir(parents=True,exist_ok=True)
    OUT.write_text(json.dumps(run(),ensure_ascii=False,indent=2)+'\n',encoding='utf-8',newline='\n')
    print(OUT)

