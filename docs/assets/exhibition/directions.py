"""Three independent SYNAPSE visual proof directions (Blender scenes, not UI)."""
import bpy, math, os, sys
from mathutils import Vector
from math import radians as R
root = sys.argv[sys.argv.index('--')+1] if '--' in sys.argv else os.getcwd()
def material(name, h, r=.5, metal=0, emit=0):
    def c(v): return v/12.92 if v<=.04045 else ((v+.055)/1.055)**2.4
    rgba=tuple(c(int(h[i:i+2],16)/255) for i in (0,2,4))+(1,)
    m=bpy.data.materials.new(name);m.use_nodes=True
    p=m.node_tree.nodes['Principled BSDF']
    p.inputs['Base Color'].default_value=rgba;p.inputs['Roughness'].default_value=r;p.inputs['Metallic'].default_value=metal
    p.inputs['Emission Color'].default_value=rgba;p.inputs['Emission Strength'].default_value=emit
    return m
def part(name,p,d,m,b=.04,a=0):
    bpy.ops.mesh.primitive_cube_add(size=1,location=p)
    o=bpy.context.object;o.name=name;o.dimensions=d
    bpy.ops.object.transform_apply(location=False,rotation=False,scale=True)
    o.rotation_euler.z=R(a);o.data.materials.append(m)
    if b:
        mod=o.modifiers.new('Chamfer','BEVEL');mod.width=b;mod.segments=4
        o.modifiers.new('Surface normals','WEIGHTED_NORMAL')
    return o
def disc(name,p,r,d,m):
    bpy.ops.mesh.primitive_cylinder_add(vertices=56,radius=r,depth=d,location=p)
    o=bpy.context.object;o.name=name;o.data.materials.append(m)
    mod=o.modifiers.new('Turned edge radius','BEVEL');mod.width=.031;mod.segments=4
    for f in o.data.polygons:f.use_smooth=len(f.vertices)==4
    o.modifiers.new('Surface normals','WEIGHTED_NORMAL')
def trace(name,pts,m,rad=.021):
    d=bpy.data.curves.new(name,'CURVE');d.dimensions='3D';d.bevel_depth=rad;d.bevel_resolution=3;d.use_fill_caps=True
    u=d.splines.new('POLY');u.points.add(len(pts)-1)
    for p,v in zip(u.points,pts):p.co=(*v,1)
    o=bpy.data.objects.new(name,d);s.collection.objects.link(o);d.materials.append(m)
def font(path):
    return bpy.data.fonts.load(path,check_existing=True) if os.path.exists(path) else bpy.data.fonts.get('Bfont')
def label(name,body,p,size,m,f, align='LEFT'):
    d=bpy.data.curves.new(name,'FONT');d.body=body;d.size=size;d.font=f;d.align_x=align
    o=bpy.data.objects.new(name,d);s.collection.objects.link(o);d.materials.append(m);o.location=p
    return o
def cardtext(name,body,x,y,size,m,f=None):
    o=label(name,body,(x,y,-9),size,m,f or sans);o.parent=cam;return o
def soft(name,p,aim,power,c,w,h):
    d=bpy.data.lights.new(name,'AREA');d.energy=power;d.color=c;d.shape='RECTANGLE';d.size=w;d.size_y=h
    o=bpy.data.objects.new(name,d);s.collection.objects.link(o);o.location=p
    o.rotation_euler=(Vector(aim)-o.location).to_track_quat('-Z','Y').to_euler()
def setup(key,p,target,width=13.30):
    global s,cam,wide,serif,sans,mono
    bpy.ops.wm.read_factory_settings(use_empty=True)
    s=bpy.context.scene;s.render.engine='CYCLES';s.cycles.use_denoising=False;s.cycles.samples=21;s.cycles.adaptive_threshold=.1
    s.cycles.max_bounces=5
    s.render.resolution_x=820;s.render.resolution_y=490
    s.render.image_settings.file_format='PNG';s.render.image_settings.color_mode='RGB';s.render.filepath=os.path.join(root,key+'.png')
    s.world=bpy.data.worlds.new('Ambient environment');s.world.use_nodes=True
    b=s.world.node_tree.nodes['Background'];b.inputs[0].default_value=(.28,.31,.35,1);b.inputs[1].default_value=.33
    sans=font('/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf')
    serif=font('/usr/share/fonts/truetype/liberation/LiberationSerif-Regular.ttf')
    mono=font('/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf')
    bpy.ops.object.camera_add(location=p);cam=bpy.context.object;cam.name='Editorial camera';cam.data.type='ORTHO';cam.data.ortho_scale=width
    cam.rotation_euler=(Vector(target)-cam.location).to_track_quat('-Z','Y').to_euler();s.camera=cam
def rule(x1,x2,y,m):
    q=part('Editorial rule',((x1+x2)/2,y,-9),(x2-x1,.012,.01),m,0);q.parent=cam
def render(): bpy.ops.render.render(write_still=True)
def A():
    setup('01-instrument',(0,-7.8,12.8),(0,0,.40))
    dusk=material('Warm black sweep','242327');carbon=material('Machined ceramic carbon','454349',.29,.7)
    bronze=material('Cut-section brass','d69658',.25,.82);slate=material('Glass-filled polymer','242631',.36,.47)
    gold=material('Copper conductor','e9a667',.25,.51,.16);ink=material('Warm ivory lettering','f5ecdc',.62,0,1)
    dim=material('Editorial copper ink','e4ae7b',.6,0,.65)
    part('Dusk set',(0,0,-.18),(25,25,.24),dusk,0)
    x=2.75
    part('Machine-side foundation',(x,-.03,.23),(5.0,3.52,.53),carbon,.20,-9)
    part('Inset chassis seam',(x,0,.51),(4.86,3.39,.07),bronze,.035,-9)
    for i in range(8):
        part('Base heatsink rib',(3.97+(i-3.5)*.14,-.68,.605),(.06,1.34,.09),bronze,.023,-9)
    for dx,dy in [(-1.71,-.78),(-1.59,1.08),(1.59,1.08)]:
        disc('Foundation contact',(x+dx,dy,.65),.27,.25,slate)
    part('Scoped routing carriage',(x,.34,1.82),(4.54,2.94,.24),slate,.13,-9)
    trace('Routing path on cartridge',[(x-1.6,.18,1.96),(x-.8,.18,1.96),(x-.8,.43,1.96),(x+.78,.43,1.96),(x+.78,-.11,1.96),(x+1.66,-.11,1.96)],gold,.03)
    for dx in (-1.6,1.66):disc('Retained guide', (x+dx,.18,2.04),.17,.20,bronze)
    part('Input wafer: the check before forwarding',(x,.73,3.05),(4.04,2.52,.14),bronze,.085,-9)
    part('Baked insulator inset',(x,.73,3.14),(3.59,2.07,.035),slate,.052,-9)
    for j in range(5):
        part('Ingress pads',(x-.62+j*.23,.76,3.177),(.12,1.34,.022),bronze,.023,-9)
    soft('Top detail softbox',(-2,4,7),(1,.1,.8),1250,(1,.85,.70),7,3)
    soft('Metal rim',(7.9,3.1,5.2),(3,0,1),890,(1,.71,.47),4,1.5)
    soft('Ebon cold edge',(3,-5.5,4.9),(3,0,1),480,(.66,.79,1),5,1.8)
    cardtext('Book label','S Y N A P S E   /   0 1',-6.05,3.26,.23,dim,mono)
    rule(-6.05,-1.13,2.88,dim)
    cardtext('Opening title','The local',-6.09,1.35,1.14,ink,serif)
    cardtext('Opening title','instrument',-6.09,.16,1.14,ink,serif)
    cardtext('Qualitative locator','A request enters. Windows does the work.',-6.02,-.58,.34,ink)
    cardtext('Chapter labels','OWNER CHECK / SCOPES / LOCAL EXECUTION',-6.02,-3.25,.22,dim,mono)
    render()
def B():
    setup('02-workbench',(0,0,16),(0,0,0))
    paper=material('Warm gray paper','bfb6a6',.78)
    note=material('Uncoated ivory stock','f4eadd',.72)
    black=material('Carbon-black ink','222529',.6,0,.16)
    faded=material('Pressed black annotation','554841',.7,0,.08)
    cinnabar=material('Dried red annotation','90482b',.54,0,.12)
    signal=[material(n,h,.42,.03) for n,h in [('Slate','6a87b2'),('Tan','bb956d'),('Teal','639e92'),('Violet','8d719e')]]
    part('Archival desk',(0,0,-.18),(24,24,.27),paper,0)
    part('Archival source sheet',(1.43,-.33,.032),(5.62,4.42,.12),note,.077,-7)
    part('Captured test-pattern tile',(3.19,-.31,.24),(4.11,2.68,.13),black,.074,7)
    for i,m in enumerate(signal):
        q=(-.91,.91)[i%2];v=(.515,-.515)[i//2]
        a=R(7); xx=q*math.cos(a)-v*math.sin(a);yy=q*math.sin(a)+v*math.cos(a)
        part('Verified pattern quadrant, rebuilt in geometry',(3.19+xx,-.31+yy,.32),(1.77,.99,.032),m,.018,7)
    for i in range(3):
        part('Index sheet edge',(4.17+i*.14,-1.87-i*.15,.37+i*.06),(2.14,.61,.055),[cinnabar,black,note][i],.038,-6)
    trace('Annotated starting point',( (1.32,1.19,.18),(2.07,1.42,.18),(2.29,1.17,.18)),cinnabar,.018)
    soft('Skylight',(-4.2,4.0,7.2),(.5,.2,0),850,(1,.87,.73),5,3.8)
    soft('Broad bounce',(5.4,-3.2,5.9),(1.3,0,0),365,(.80,.90,1),6,4)
    cardtext('Book label','S Y N A P S E   /   0 2',-6.02,3.25,.24,cinnabar,mono)
    rule(-6.02,6.02,2.87,cinnabar)
    cardtext('Opening title','The evidence',-6.09,1.32,1.03,black,serif)
    cardtext('Opening title','workbench',-6.09,.16,1.04,black,serif)
    cardtext('Prompt sample','“Show me the test window.”',-6.02,-.63,.39,black)
    cardtext('Factual qualifier','Physical recreation of the verified fixture; not a screenshot.',-6.02,-3.23,.26,faded)
    cardtext('On plate','EXHIBIT 01  /  IMAGE RETURN',1.35,1.67,.25,cinnabar,mono)
    render()
def C():
    setup('03-relay',(0,-3.0,16.4),(0,.10,.1))
    ocean=material('Deep transport ground','162932',.42,.38)
    ridge=material('Machined topology ridge','334752',.5,.56)
    shade=material('Machine-side bed','273640',.66,.44)
    coral=material('Amber request','f2a969',.36,.42,.36)
    mint=material('Muted sea glass result','96d0c8',.32,.37,.40)
    white=material('Sea smoke engraving','e9edea',.58,0,1)
    faded=material('Signal engineering caption','83a1ae',.62,0,.71)
    part('Continuous trough',(0,0,-.12),(24,20,.22),ocean,0)
    part('Raised Windows landmass',(4.2,-.52,.26),(3.14,3.63,.61),shade,.22)
    for i in range(7):
        part('Striated machining line',(4.16,(i-3)*.33,.578),(2.55,.025,.022),ridge,.009)
    for i in range(4):
        part('Assistant dock',(-4.55,(i-1.5)*.22,.18+i*.035),(1.96-.06*i,.16,.24),ridge,.04)
    part('Hosted owner gate assembly',(.29,-.19,.46),(1.30,.55,1.07),shade,.11)
    part('Hosted owner gate top cap',(.29,-.19,1.00),(1.44,.68,.068),ridge,.032)
    for j in range(3):part('Gate contacts',(-.04+j*.31,-.19,1.08),(.10,.37,.02),coral,.01)
    line=[(-4.7,.08,.33),(-2.65,.08,.28),(-2.0,-.44,.20),(.31,-.44,.19),(2.23,-.44,.22),(3.03,.32,.62),(4.75,.32,.62)]
    trace('Outbound request trace',line,coral,.045)
    back=[(4.75,-.32,.62),(3.13,-.32,.62),(2.33,-1.15,.18),(.24,-1.15,.18),(-2.56,-1.15,.18),(-3.40,-.59,.22),(-4.70,-.59,.34)]
    trace('Return result trace',back,mint,.041)
    # Symbolic arrowheads make direction redundant with color.
    for x,y,sig,c in [(-2.87,.08,1,coral),(1.53,-.44,1,coral),(-1.53,-1.15,-1,mint)]:
        trace('Raised arrowhead',[(x-.16*sig,y-.105,.31),(x,y,.31),(x-.16*sig,y+.105,.31)],c,.027)
    soft('Cold atmospheric strip',(-3.5,4.5,6.5),(0,.1,0),1050,(.63,.86,1),9,1.45)
    soft('Right reflected rim',(6.1,-2,4.4),(2.0,.1,0),680,(1,.82,.63),5,2.1)
    cardtext('Book label','S Y N A P S E   /   0 3',-6.02,3.29,.23,faded,mono)
    cardtext('Opening title','Signal & return',-6.09,1.92,1.05,white,serif)
    cardtext('Qualitative locator','What crosses the boundary. What stays on Windows.',-6.02,1.35,.35,white)
    cardtext('Assistant terminal label','CHAT',-5.1,-2.10,.32,white,mono)
    cardtext('Hosted boundary label','OWNER CHECK',-.73,-2.10,.32,white,mono)
    cardtext('Local boundary label','WINDOWS',3.46,-2.10,.32,white,mono)
    rule(-6.02,6.02,-2.71,faded)
    cardtext('Signal legend','REQUEST  >',-.71,-3.30,.22,coral,mono)
    cardtext('Signal legend','<  RESULT',1.43,-3.30,.22,mint,mono)
    render()
for fn in (A,B,C):fn()
