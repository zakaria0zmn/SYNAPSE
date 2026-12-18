"""SYNAPSE: The Return Path, an original procedural Blender scene.
Usage: blender -b -t 2 --python return_hero.py -- /path/hero.png [resolution-percent]
Optional font override: SYNAPSE_SERIF, SYNAPSE_SANS, SYNAPSE_MONO.
"""
import bpy
import math
import os
import sys
from mathutils import Vector

bpy.ops.wm.read_factory_settings(use_empty=True)
args = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
out = args[0] if args else os.path.join(os.path.dirname(os.path.abspath(__file__)), 'return-hero.png')
scale = int(args[1]) if len(args) > 1 else 100
s = bpy.context.scene

def rgb(h):
    def lin(v):
        return v / 12.92 if v < .04045 else ((v + .055) / 1.055) ** 2.4
    return (*(lin(int(h[i:i+2], 16) / 255) for i in (0, 2, 4)), 1)

def metal(name, col, rough, metalness, grain=0, axis=(1, 1, 1)):
    m = bpy.data.materials.new(name)
    m.diffuse_color = rgb(col)
    m.use_nodes = True
    n, l = m.node_tree.nodes, m.node_tree.links
    b = n.get('Principled BSDF')
    b.inputs['Base Color'].default_value = rgb(col)
    b.inputs['Metallic'].default_value = metalness
    b.inputs['Roughness'].default_value = rough
    if grain:
        t = n.new('ShaderNodeTexCoord')
        v = n.new('ShaderNodeVectorMath')
        v.operation = 'MULTIPLY'
        v.inputs[1].default_value = axis
        l.new(t.outputs['Generated'], v.inputs[0])
        q = n.new('ShaderNodeTexNoise')
        q.inputs['Scale'].default_value = 43
        q.inputs['Detail'].default_value = 2
        l.new(v.outputs[0], q.inputs['Vector'])
        bump = n.new('ShaderNodeBump')
        bump.inputs['Strength'].default_value = .22
        bump.inputs['Distance'].default_value = grain
        l.new(q.outputs['Fac'], bump.inputs['Height'])
        l.new(bump.outputs['Normal'], b.inputs['Normal'])
        ramp = n.new('ShaderNodeMapRange')
        ramp.inputs['To Min'].default_value = max(.02, rough-.09)
        ramp.inputs['To Max'].default_value = rough+.09
        l.new(q.outputs['Fac'], ramp.inputs['Value'])
        l.new(ramp.outputs['Result'], b.inputs['Roughness'])
    return m

def ink(name, col, strength=.92):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    n, l = m.node_tree.nodes, m.node_tree.links
    n.clear()
    e, o = n.new('ShaderNodeEmission'), n.new('ShaderNodeOutputMaterial')
    e.inputs['Color'].default_value = rgb(col)
    e.inputs['Strength'].default_value = strength
    l.new(e.outputs[0], o.inputs[0])
    return m

carbon = metal('Ceramic bead-blasted anodized aluminum', '343639', .40, .74, .018)
soot = metal('Soft carbon enclosure', '222226', .51, .42, .011)
rib = metal('Gunmetal fine tooth', '5c5c60', .26, .78)
bronze = metal('Warm brushed bronze', 'bc8557', .29, .84, .015, (1, 8, 3))
copper = metal('Smoked copper', 'a85c32', .34, .85, .012, (5, 1, 2))
bright = metal('Polished rim / chamfer', 'e8b181', .19, .91)
dark = metal('Obsidian bore', '13161b', .38, .32)
floor = metal('Charcoal concrete sweep', '1a1a1d', .67, .15, .012)
keypad = metal('Vitreous black inset', '28272c', .22, .51)
nail = metal('Cold service hardware', 'b7ada5', .22, .89)
palette = ink('Parchment engraving', 'f2e8d5', 1.1)
caption = ink('Muted copperplate', 'bd926c')
minor = ink('Engineering pencil', '89817b')
ledger = ink('Faint coordinate guides', '61544a', .61)
lit = ink('Channel lit copper', 'e6a86d', 1.28)
etched = ink('Equipment lettering', 'c79268', .73)

def finish(o, m, bevel=0, weight=True):
    if m: o.data.materials.append(m)
    if bevel:
        b = o.modifiers.new('Machine radius', 'BEVEL')
        b.width, b.segments = bevel, 4
        b.limit_method = 'ANGLE'
    if weight:
        o.modifiers.new('Face-weighted normals', 'WEIGHTED_NORMAL')
    return o

def box(name, pos, dims, m, bevel=.04, yaw=0):
    bpy.ops.mesh.primitive_cube_add(size=1, location=pos)
    o = bpy.context.object
    o.name = name
    o.dimensions, o.rotation_euler.z = dims, yaw
    bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)
    return finish(o, m, bevel)

def plate(name, pos, w, h, d, cut, m, bevel=.045):
    x,y,z=pos
    a,b=w/2,h/2
    poly=[(-a+cut,-b),(a-cut,-b),(a,-b+cut),(a,b-cut),(a-cut,b),(-a+cut,b),(-a,b-cut),(-a,-b+cut)]
    vertices=[(x+u,y+v,z+zoff) for zoff in (-d/2,d/2) for u,v in poly]
    faces=[tuple(reversed(range(8))),tuple(range(8,16))]+[(i,(i+1)%8,(i+1)%8+8,i+8) for i in range(8)]
    mesh=bpy.data.meshes.new(name)
    mesh.from_pydata(vertices,[],faces)
    mesh.update()
    o=bpy.data.objects.new(name,mesh)
    bpy.context.collection.objects.link(o)
    return finish(o,m,bevel)

def disc(name,pos,r,d,m,bevel=.012):
    bpy.ops.mesh.primitive_cylinder_add(vertices=112,radius=r,depth=d,location=pos)
    o=bpy.context.object
    o.name=name
    for p in o.data.polygons:
        p.use_smooth=len(p.vertices)==4
    return finish(o,m,bevel)

def annulus(name,pos,ri,ro,d,m,bevel=.012,start=0,span=math.tau):
    x,y,z=pos
    full=abs(span-math.tau)<.00001
    n=112 if full else max(8,int(112*span/math.tau))
    angles=[start+span*i/n for i in range(n if full else n+1)]
    N=len(angles)
    verts=[(x+r*math.cos(a),y+r*math.sin(a),z+v) for r,v in ((ri,-d/2),(ro,-d/2),(ro,d/2),(ri,d/2)) for a in angles]
    faces=[]
    for i in range(n):
        j=(i+1)%N
        faces.extend([(i,j,N+j,N+i),(N+i,N+j,2*N+j,2*N+i),(2*N+i,2*N+j,3*N+j,3*N+i),(3*N+i,3*N+j,j,i)])
    if not full:
        faces.extend([(0,N,2*N,3*N),(N-1,4*N-1,3*N-1,2*N-1)])
    mesh=bpy.data.meshes.new(name)
    mesh.from_pydata(verts,[],faces)
    mesh.update()
    o=bpy.data.objects.new(name,mesh)
    bpy.context.collection.objects.link(o)
    return finish(o,m,bevel)

def findfont(var, candidates):
    for f in [os.environ.get(var,''),*candidates]:
        if os.path.isfile(f):
            return bpy.data.fonts.load(f, check_existing=True)
    return bpy.data.fonts.get('Bfont')

serif=findfont('SYNAPSE_SERIF',['/usr/share/fonts/truetype/noto/NotoSerifDisplay-Regular.ttf','/usr/share/fonts/truetype/liberation/LiberationSerif-Regular.ttf','C:/Windows/Fonts/times.ttf'])
sans=findfont('SYNAPSE_SANS',['/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf','C:/Windows/Fonts/arial.ttf'])
mono=findfont('SYNAPSE_MONO',['/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf','C:/Windows/Fonts/consola.ttf'])

def text(name, body, p, sz, font, mat, spacing=1, align='LEFT'):
    c=bpy.data.curves.new(name,'FONT')
    c.body, c.font, c.size, c.space_character, c.align_x=body,font,sz,spacing,align
    o=bpy.data.objects.new(name,c)
    bpy.context.collection.objects.link(o)
    o.location=p
    c.materials.append(mat)
    return o

def line(name,a,b,width,mat):
    v=Vector(b)-Vector(a)
    o=box(name,tuple((Vector(a)+Vector(b))/2),(v.length,width,.012),mat,0,math.atan2(v.y,v.x))
    return o

def aim(o,target): o.rotation_euler=(Vector(target)-o.location).to_track_quat('-Z','Y').to_euler()

# The Return Path: a non-literal sectional visualization of the gateway.
# Objects on the right are one composed assembly; labels are Blender typography.
def wire(name,pts,r,mat):
    d=bpy.data.curves.new(name,'CURVE');d.dimensions='3D';d.bevel_depth=r;d.bevel_resolution=4;d.use_fill_caps=True
    sp=d.splines.new('POLY');sp.points.add(len(pts)-1)
    for p,v in zip(sp.points,pts):p.co=(*v,1)
    o=bpy.data.objects.new(name,d);bpy.context.collection.objects.link(o);d.materials.append(mat);return o
def rounded_path(name,points,r,mat,k=.22):
    # Quadratic elbow fillets produce deliberate, machined bend radii.
    sequence=[Vector(points[0])]
    for i in range(1,len(points)-1):
        a,b,c=map(Vector,points[i-1:i+2])
        i1=b+(a-b)*k; i2=b+(c-b)*k
        for j in range(12):
            t=j/11; sequence.append((1-t)**2*i1+2*(1-t)*t*b+t*t*i2)
    sequence.append(Vector(points[-1]))
    return wire(name,sequence,r,mat)
teal=metal('Oxidized teal return conductor','6eaea3',.28,.54,.005)
teal_bright=ink('Muted teal readback edge','71bbb0',.6)
palebronze=metal('Satin bronze housing','e2a66f',.23,.88,.011,(5,1,3))
coal=metal('DLC-coated frame','10151c',.30,.82,.008)
cast=metal('Fine dark carbon bed','121419',.57,.48,.007)
inkwarm=ink('Editorial ivory','f4ead8',1.10)
inkaccent=ink('Soft copper chapter mark','d39e72',1.02)
dimmark=ink('Etched neutral gray','a5a096',.8)
sweep=metal('Blackened steel sweep','1b1a1b',.54,.25,.008)
box('Infinite background sweep',(0,0,-.14),(70,70,.26),sweep,0)

# Iconic turned ring is now exposed rather than ornamented on an opaque box.
before=set(s.objects)
plate('Tungsten perimeter',(0,0,.095),5.95,3.60,.205,.29,coal,.077)
plate('Light-cut lower material',(0,0,.29),6.02,3.65,.22,.34,bronze,.052)
plate('Counterbore layer',(0,0,.47),6.01,3.63,.18,.36,coal,.049)
plate('Carbon sled',(0,0,.59),5.89,3.53,.12,.30,carbon,.04)
for X in (-2.62,2.62):
    for Y in (-1.42,1.42):
        disc('Shell screw receiver',(X,Y,.657),.126,.025,coal,.012)
        disc('Hex witness',(X,Y,.68),.072,.021,nail,.007)
        box('Keyway',(X,Y,.695),(.067,.016,.011),coal,.002,.5)

# Lower deck: twin rails, with a marked request line and segmented readback line.
for j in range(14):
    X=-1.95+.235*j
    box('Machined cooling detail',(X,1.36,.673),(.074,.38,.028),bronze,.017)
    box('Machined cooling detail',(X,-1.36,.673),(.074,.38,.028),bronze,.017)
a=[(-2.92,-.36,.76),(-1.96,-.36,.76),(-1.69,.10,.76),(-.42,.10,.76),(.14,-.10,.76),(2.84,-.1,.76)]
rounded_path('Copper request conductor',a,.031,palebronze)
b=[(2.91,.24,.76),(1.81,.24,.76),(1.4,.48,.76),(.27,.48,.76),(-.12,.69,.76),(-2.89,.69,.76)]
rounded_path('Oxidized return conductor',b,.027,teal)
for i in range(5): box('Return contact',(-2.36+.21*i,.80,.679),(.093,.035,.02),teal,.004)
for y,m in ((-.36,bright),(.69,teal)):
    for x in (-3.05,3.03): box('Machined signal port',(x,y,.74),(.30,.23,.15),coal,.031)
    box('Bridge aperture',(-3.18,y,.747),(.039,.122,.044),m,.008)

# Intermediate C-frame. Voids allow the reader to see the lower signal rails.
for side,ang in zip((-1,1),(13,-13)):
    plate('Gapped bearing frame',(side*1.68,.15,1.44),2.04,2.59,.37,.25,carbon,.07)
    plate('Exposed conductive face',(side*1.68,.15,1.63),1.87,2.46,.112,.22,bronze,.045)
    plate('Insulated laminated cover',(side*1.68,.15,1.700),1.66,2.21,.073,.16,coal,.035)
    for j in range(7):
        box('Deck radiation fin',(side*1.71,-.77+.24*j,1.757),(1.03,.075,.047),carbon,.013)
    for Y in (-.86,.93):
        disc('Frame bolt',(side*2.19,Y,1.764),.095,.046,nail,.012)
# Turned bore supports in rising layers, with an open sector exposing metal layers.
for Z,RI,RO,D,M,ST,SP in (
    (.72,1.03,1.31,.19,coal,0,math.tau),
    (.85,.83,1.22,.10,palebronze,.18,5.48),
    (1.26,.68,1.25,.16,copper,.14,5.60),
    (1.42,.74,1.24,.19,coal,.16,5.45),
    (1.58,.84,1.26,.09,palebronze,.15,5.40),
    (1.780,.66,1.22,.16,bronze,.19,5.50),
    (1.882,1.14,1.25,.051,bright,.18,5.49),
    (2.036,.77,1.18,.12,coal,.20,5.40),
    (2.111,.80,1.133,.065,palebronze,.20,5.42),
    (2.16,.76,.82,.038,bright,.20,5.42),
):
    annulus('Turned bearing / exposed radial section',(0,.08,Z),RI,RO,D,M,.024,ST,SP)
for j in range(36):
    t=.23+5.30*j/35
    u,v=math.cos(t),math.sin(t)
    box('Calibrated section index',(1.015*u,.08+1.015*v,2.151),(.104,.020 if j%5==0 else .010,.012),coal,.003,t)
for i in range(3):
    t=math.radians(28+120*i)
    X,Y=1.52*math.cos(t),1.24*math.sin(t)+.08
    disc('Exposed structural standoff',(X,Y,1.07),.086,.71,bright,.012)
    disc('Standoff shoulder',(X,Y,1.14),.12,.09,copper,.012)
# Offset translucent-looking suspended transfer bridge; the inlays are two paths.
plate('Floating milled transfer yoke',(-.09,.52,2.64),3.76,1.32,.22,.24,coal,.09)
plate('Beveled bright face',(-.09,.52,2.763),3.57,1.14,.071,.20,palebronze,.041)
plate('Inlaid ceramic routing layer',(-.09,.52,2.819),3.39,.97,.054,.19,coal,.035)
for y,m in ((.32,palebronze),(.63,teal)):
    pts=[(-1.48,y,2.859),(-.90,y,2.859),(-.66,y+.14,2.859),(.61,y+.14,2.859),(.86,y,2.859),(1.44,y,2.859)]
    rounded_path('Transfer yoke inlay',pts,.025,m)
    for x in (-1.50,1.45): disc('Polished signal terminus',(x,y,2.867),.060,.025,m,.012)
# Unlabeled structural bolts make the exploded unit architectonic, not electronic stock art.
for y in (.11,.94):
    for x in (-1.73,1.54):
        disc('Yoke assembly witness',(x,y,2.855),.032,.013,nail)
assembly=bpy.data.objects.new('Return path sectional assembly',None);bpy.context.collection.objects.link(assembly)
for o in set(s.objects)-before-{assembly}:o.parent=assembly
assembly.location=(3.90,-.12,0)
assembly.rotation_euler.z=math.radians(-18)

def area(name,pos,target,power,col,wh):
    d=bpy.data.lights.new(name,'AREA');d.energy=power;d.color=rgb(col)[:3];d.shape='RECTANGLE'
    d.size,d.size_y=wh
    o=bpy.data.objects.new(name,d);s.collection.objects.link(o);o.location=pos;aim(o,target)
s.world=bpy.data.worlds.new('Warm-black room')
s.world.use_nodes=True
s.world.node_tree.nodes.get('Background').inputs[0].default_value=rgb('8a889a')
s.world.node_tree.nodes.get('Background').inputs[1].default_value=.14
area('Long diffusion daylight',(-.65,2.85,9.85),(4.4,.1,.7),1030,'ffe7d1',(8.6,3.6))
area('Caramel machined cut light',(8.5,1.85,5.7),(3.7,.3,1.3),1060,'ffbc80',(4.6,1.42))
area('Blue steel back edge',(3.1,5.0,5.6),(3.3,.1,.34),660,'b9d9f1',(7.0,1.3))
area('Soft near lift',(4.8,-7.5,3.3),(3.4,-.2,1.05),260,'e2d1c3',(7.0,3.1))

bpy.ops.object.camera_add(location=(0,-7.5,15.2))
cam=bpy.context.object
cam.name='The Return Path / view one'
cam.data.type='ORTHO';cam.data.ortho_scale=16.2
aim(cam,(0,0,.45))
s.camera=cam
def cam_text(name,body,x,y,size,font,mat,spacing=1):
    o=text(name,body,(x,y,-8.5),size,font,mat,spacing);o.parent=cam
def cam_rule(name,x1,x2,y,m):
    o=box(name,((x1+x2)/2,y,-8.5),(x2-x1,.015,.012),m,0);o.parent=cam
cam_text('Exhibition title','SYNAPSE',-7.23,.05,1.54,serif,inkwarm,.99)
cam_text('Chapter','T H E   R E T U R N   P A T H',-7.18,1.54,.30,mono,inkaccent)
cam_text('One sentence','The work stays on Windows.',-7.17,-.62,.34,sans,inkwarm)
cam_text('Exhibition locator','F I G . 0 0   /   S E C T I O N A L   S T U D Y',-7.17,-2.88,.156,mono,dimmark)
cam_rule('Title rule',-7.18,-4.72,1.88,inkaccent)

s.render.engine='CYCLES'
s.cycles.samples=21 if scale<100 else 64
s.cycles.adaptive_threshold=.06
s.cycles.use_denoising=False
s.cycles.max_bounces=6
s.cycles.diffuse_bounces=3
s.cycles.glossy_bounces=4
s.view_settings.view_transform='AgX'
s.render.resolution_x=1440
s.render.resolution_y=630
s.render.resolution_percentage=scale
s.render.image_settings.file_format='PNG'
s.render.image_settings.color_mode='RGB'
s.render.image_settings.compression=75
s.render.filepath=os.path.abspath(out)
bpy.ops.render.render(write_still=True)
