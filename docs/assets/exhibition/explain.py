"""Original SYNAPSE explanation plates. Synthetic examples only.
Example: blender -b -t 4 --python-exit-code 7 --python explain.py -- ./output all 100
Pass 'case', 'modes', or 'all' as the mode; resolution percent optional.
"""
import bpy, math, os, sys
from pathlib import Path
from mathutils import Vector
args=sys.argv[sys.argv.index('--')+1:] if '--' in sys.argv else []
output=Path(args[0] if args else 'renders').resolve()
mode=args[1] if len(args)>1 else 'all'
pct=int(args[2]) if len(args)>2 else 100
output.mkdir(parents=True,exist_ok=True)

def srgb(h):
    def linear(n): return n/12.92 if n<=.04045 else ((n+.055)/1.055)**2.4
    return tuple(linear(int(h[k:k+2],16)/255) for k in (0,2,4))+(1,)
def surface(name,h,metal=0,rough=.58):
    m=bpy.data.materials.new(name);m.use_nodes=True
    p=m.node_tree.nodes['Principled BSDF']
    p.inputs['Base Color'].default_value=srgb(h);p.inputs['Metallic'].default_value=metal
    p.inputs['Roughness'].default_value=rough
    return m
def ink(name,h,level=1):
    m=bpy.data.materials.new(name);m.use_nodes=True
    n=m.node_tree.nodes;n.clear();e=n.new('ShaderNodeEmission');o=n.new('ShaderNodeOutputMaterial')
    e.inputs[0].default_value=srgb(h);e.inputs[1].default_value=level
    m.node_tree.links.new(e.outputs[0],o.inputs[0]);return m

def block(name,pos,d,m,b=.035,a=0,parent=None):
    bpy.ops.mesh.primitive_cube_add(size=1)
    o=bpy.context.object;o.name=name
    for v in o.data.vertices:
        for i in range(3):v.co[i]*=d[i]
    o.location=pos;o.rotation_euler.z=math.radians(a);o.data.materials.append(m)
    if b:
        f=o.modifiers.new('Crafted edge','BEVEL');f.width=b;f.segments=4
        o.modifiers.new('Weighted normals','WEIGHTED_NORMAL')
    if parent:o.parent=parent
    return o
def disc(name,p,r,d,m):
    bpy.ops.mesh.primitive_cylinder_add(vertices=48,radius=r,depth=d,location=p)
    o=bpy.context.object;o.name=name;o.data.materials.append(m)
    mod=o.modifiers.new('Beveled turned edge','BEVEL');mod.width=.017;mod.segments=4
    return o
def font(*paths):
    for x in paths:
        if x and Path(x).exists():return bpy.data.fonts.load(x,check_existing=True)
    return bpy.data.fonts.get('Bfont')
def txt(name,value,p,size,m,f=None,a=0,parent=None,align='LEFT'):
    d=bpy.data.curves.new(name,'FONT');d.body=value;d.size=size;d.font=f or sans
    d.align_x=align;d.resolution_u=10
    o=bpy.data.objects.new(name,d);s.collection.objects.link(o);o.data.materials.append(m)
    o.location=p;o.rotation_euler.z=math.radians(a)
    if parent:o.parent=parent
    return o
def over(value,x,y,size,m,f=None,align='LEFT'):
    return txt(value,value,(x,y,-10),size,m,f,parent=cam,align=align)
def strip(name,pts,r,m,parent=None):
    d=bpy.data.curves.new(name,'CURVE');d.dimensions='3D';d.bevel_depth=r;d.bevel_resolution=3
    d.use_fill_caps=True
    sp=d.splines.new('POLY');sp.points.add(len(pts)-1)
    for p,v in zip(sp.points,pts):p.co=(*v,1)
    o=bpy.data.objects.new(name,d);s.collection.objects.link(o);d.materials.append(m)
    if parent:o.parent=parent
    return o
def rule(name,x1,x2,y,m):
    block(name,((x1+x2)/2,y,-10.01),(x2-x1,.013,.010),m,0,parent=cam)
def lamp(name,p,target,energy,color,w,h):
    d=bpy.data.lights.new(name,'AREA');d.shape='RECTANGLE';d.size=w;d.size_y=h;d.color=color;d.energy=energy
    o=bpy.data.objects.new(name,d);s.collection.objects.link(o);o.location=p
    o.rotation_euler=(Vector(target)-o.location).to_track_quat('-Z','Y').to_euler()
def setup(name,size,extent,p=(0,0,18),look=(0,0,0)):
    global s,cam,serif,sans,mono,heavy
    bpy.ops.wm.read_factory_settings(use_empty=True);s=bpy.context.scene
    s.render.engine='CYCLES';s.cycles.samples=21 if pct<100 else 48
    s.cycles.adaptive_threshold=.075;s.cycles.use_denoising=False;s.cycles.max_bounces=4
    s.view_settings.view_transform='AgX'
    s.render.resolution_x,s.render.resolution_y=size;s.render.resolution_percentage=pct
    s.render.image_settings.file_format='PNG';s.render.image_settings.color_mode='RGB'
    s.render.image_settings.compression=74;s.render.filepath=str(output/(name+'.png'))
    s.world=bpy.data.worlds.new('Neutral ambient');s.world.use_nodes=True
    b=s.world.node_tree.nodes['Background'];b.inputs[0].default_value=(.59,.608,.66,1);b.inputs[1].default_value=.29
    serif=font(os.getenv('SYNAPSE_SERIF'),'/usr/share/fonts/truetype/noto/NotoSerifDisplay-Regular.ttf','/usr/share/fonts/truetype/liberation/LiberationSerif-Regular.ttf','C:/Windows/Fonts/georgia.ttf')
    sans=font(os.getenv('SYNAPSE_SANS'),'/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf','C:/Windows/Fonts/arial.ttf')
    heavy=font('/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf','C:/Windows/Fonts/arialbd.ttf')
    mono=font(os.getenv('SYNAPSE_MONO'),'/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf','C:/Windows/Fonts/consola.ttf')
    bpy.ops.object.camera_add(location=p);cam=bpy.context.object
    cam.rotation_euler=(Vector(look)-cam.location).to_track_quat('-Z','Y').to_euler();s.camera=cam
    cam.data.type='ORTHO';cam.data.sensor_fit='HORIZONTAL';cam.data.ortho_scale=extent
def render():bpy.ops.render.render(write_still=True)
def case():
    setup('case-study',(1192,1344),10.4,p=(0,-2.4,18))
    ground=surface('Warm cloth substrate','c7b9a4',0,.77)
    body=surface('Steel tooling','36414a',.53,.36)
    bronze=surface('Stamped copper foil','b77a51',.73,.39)
    cream=surface('Pressed off-white card stock','eee7db',0,.75)
    tint=surface('Screenshot glass','1a242b',.20,.34)
    teal=surface('Sea-glass return token','578c7b',.21,.38)
    amber=surface('Copper-fleck edit token','bf7450',.43,.35)
    rust=surface('Failed assertion mark','a05242',.20,.45)
    charcoal=ink('Working dark ink','252925',.66)
    muted=ink('Warm gray ink','51453b',.62)
    steelink=ink('Dark petrol tool label','243c43',.67)
    accent=ink('Copper annotation ink','7b3b23',.69)
    tealtext=ink('Positive report text','285144',.68)
    white=ink('Paper light','f2ebdb',1)
    rulemat=ink('Pressed hairlines','9a8876',.82)
    block('Exhibit paper sweep',(0,0,-.16),(28,25,.28),ground,0)
    lamp('Daylit bench',(-5.7,5.3,9.3),(0,0,0),1450,(1,.9,.78),8.3,5.0)
    lamp('Cut-line reflector',(5.5,1.1,6.9),(2,0,.2),740,(.77,.87,1),5.5,2.5)
    lamp('Lower bounce',(1,-7.5,6.0),(0,-1.9,0),220,(1,.86,.78),6.2,3.0)
    x=-4.56
    over('WORKFLOW EXAMPLE   /   FICTIONAL PROJECT',x,5.11,.24,accent,mono)
    title=font('/usr/share/fonts/truetype/liberation/LiberationSerif-Bold.ttf','C:/Windows/Fonts/georgiab.ttf')
    over('Fix a failing test',x,4.21,.75,charcoal,title)
    rule('Top chapter rule',x,4.54,3.95,rulemat)
    centers=(2.96,.72,-1.48,-3.73)
    phases=[
        ('01','Ask in chat', '“Fix the blank-label test.', 'Keep my other edits.”',None),
        ('02','Inspect the project','Read the failing test.','Check existing changes.','git_status / fs_read'),
        ('03','Edit and run tests','Make the targeted edit.','Run the project’s tests.','fs_edit / exec'),
        ('04','Return the result','Read the saved job output.','Verify the test report.','job_get / artifact_inspect'),
    ]
    for y,(n,head,line1,line2,tools) in zip(centers,phases):
        over(n,x,y+.43,.31,accent,mono)
        over(head,x+.62,y+.34,.45,charcoal,heavy)
        if tools:over(tools,x+.63,y-.12,.282,steelink,mono)
        for j,v in enumerate((line1,line2)):
            over(v,x+.63,y-(.54 if tools else .27)-j*.37,.355,charcoal)
        rule('Section rule',x,4.53,y-1.03,rulemat)
    # Move the eye downward; geometry indicates the state progression.
    for y in (1.70,-.47,-2.70):
        strip('Down arrow on seam',[(-4.40,y+.04,-9.94),(-4.40,y-.23,-9.94)],.016,accent,cam)
        strip('Arrowhead',[(-4.50,y-.14,-9.94),(-4.40,y-.23,-9.94),(-4.30,y-.14,-9.94)],.016,accent,cam)
    # First scene: an inset prompt plate. Quote lives in accessible Markdown too.
    block('Chat message slip',(2.74,2.95,.16),(3.11,1.23,.18),cream,.13,-7)
    block('Small folded chat triangle',(3.83,2.37,.15),(.32,.34,.18),cream,.051,-38)
    disc('Owner prompt mark',(1.55,3.08,.276),.137,.047,bronze)
    for i,w in enumerate((1.93,1.51)):
        block('Readable shape of two prompt lines',(2.88-(1.93-w)/2,3.16-.36*i,.27),(w,.085,.029),body,.014,-7)
    # Second scene: two distinct filed inputs, then separate change evidence.
    block('Source file',(2.32,.65,.16),(1.91,1.25,.15),body,.10,9)
    block('Test file',(3.01,.54,.29),(1.91,1.25,.15),cream,.10,-7)
    txt('Source tab','SRC',(1.66,.92,.263),.243,white,mono,8)
    txt('Failing test tab','TESTS',(2.52,.76,.383),.236,steelink,mono,-7)
    for i in range(3):
        block('Source paragraph indicator',(3.00,.55-.23*i,.392),(1.07-.16*i,.055,.02),body,.008,-7)
    disc('Prior change witness',(3.78,.19,.42),.144,.066,bronze)
    # Third scene: the execution result changes; small labels are physical inlays.
    block('Terminal output plinth',(2.74,-1.57,.13),(3.29,1.26,.23),body,.13,-5)
    block('Terminal output inset',(2.74,-1.57,.27),(3.06,1.05,.08),tint,.10,-5)
    disc('Failed state flag',(1.55,-1.45,.333),.112,.034,rust)
    disc('Passed state flag',(3.12,-1.45,.333),.112,.034,teal)
    txt('Illustrative old state','1 FAILED',(1.74,-1.51,.338),.200,white,mono,-5)
    txt('Illustrative new state','12 PASS',(3.27,-1.51,.338),.197,white,mono,-5)
    strip('State transition',[(2.54,-1.53,.34),(2.91,-1.53,.34),(2.82,-1.45,.34)],.021,amber)
    # Fourth scene: an output and a durable receipt, returned independently.
    block('Result sleeve',(2.78,-3.67,.16),(3.19,1.33,.18),bronze,.13,9)
    block('Report with matching mark',(2.82,-3.59,.28),(2.88,1.19,.13),cream,.075,9)
    txt('Report face','REPORT',(1.92,-3.49,.358),.245,steelink,mono,9)
    block('Report readout index',(2.51,-3.76,.357),(1.35,.051,.021),body,.01,9)
    block('Durable job receipt',(3.59,-4.10,.44),(1.39,.49,.113),teal,.06,-12)
    txt('Durable job face','JOB ID',(3.17,-4.17,.509),.233,white,mono,-12)
    over('Windows runs the tools. The result returns to chat.',x,-5.24,.294,steelink)
    render()

def modes():
    setup('access-modes',(1300,640),13.4,p=(0,-2.1,18))
    carbon=surface('Matte anodized studio bed','1c2229',.29,.57)
    bronze=surface('Machined copper shell','ba8055',.66,.39)
    slate=surface('Steel low-glare body','59646a',.49,.39)
    screen=surface('Thin charcoal glass','1f2c32',.33,.29)
    warm=ink('Signal amber','e9b479',1)
    aqua=ink('Pale teal route','a1c9bf',1)
    bright=ink('Neutral paper lettering','efe6d6',1)
    gray=ink('Secondary light label','b7c0bc',.91)
    subdued=ink('Divider','6b7778',.68)
    block('Three separate planes, same workstation',(0,0,-.17),(30,23,.30),carbon,0)
    lamp('Cool upper side',(-4.3,3.9,7.1),(0,0,0),1020,(.71,.88,1),8.3,3.4)
    lamp('Copper highlight',(5.7,4.2,5.2),(0,0,0),625,(1,.80,.61),4.2,2.1)
    lamp('Lower glass fill',(2.8,-7.5,3.7),(0,0,0),270,(1,.8,.72),5,2.6)
    over('Three ways to work on the same machine',-6.12,2.35,.63,bright,serif)
    rule('Header line',-6.10,6.10,1.99,subdued)
    for x,head,sub in [
        (-4.15,'Remote desktop','Drive the screen'),
        (0,'Remote CLI','Use a shell or agent'),
        (4.15,'SYNAPSE','Use tools from chat'),
    ]:
        over(head,x,-1.55,.55,bright,serif,align='CENTER')
        over(sub,x,-2.11,.37,gray,align='CENTER')
    for x in (-2.08,2.08):strip('Separation between input models',[(x,1.69,-9.97),(x,-2.34,-9.97)],.008,subdued,cam)
    # Remote desktop: window surface plus a material mouse pointer.
    x=-4.15
    block('Remote desktop screen frame',(x,.38,.25),(2.49,1.36,.22),slate,.10,-5)
    block('Remote screen area',(x,.38,.39),(2.26,1.13,.065),screen,.075,-5)
    block('Visible application title bar',(x,.78,.44),(1.88,.11,.044),bronze,.013,-5)
    for j,w in enumerate((.81,1.19,1)):
        block('Window content line',(x-.32,.50-.25*j,.449),(w,.06,.021),slate,.01,-5)
    strip('Cursor',[(x+.68,.27,.51),(x+.48,.21,.51),(x+.42,.03,.51),(x+.24,.59,.51),(x+.68,.27,.51)],.025,warm)
    # Remote CLI: an actual prompt, not assumed to be a manual-only interface.
    x=0
    block('Terminal window case',(x,.36,.24),(2.47,1.30,.23),slate,.10,6)
    block('Terminal matte panel',(x,.36,.40),(2.23,1.08,.078),screen,.076,6)
    txt('Shell prompt','>_',(-.80,.24,.47),.60,aqua,mono,6)
    for y,w in ((.37,.78),(.18,.65),(-.01,.95)):
        block('Terminal output line',(.35,y,.50),(w,.055,.018),slate,.01,6)
    # Chat and gateway: distinct glass message and adapter, linked bidirectionally.
    x=4.15
    block('Chat message case',(x-.53,.54,.25),(1.42,.88,.18),bronze,.13,-6)
    block('Chat message glass',(x-.53,.54,.36),(1.26,.72,.072),screen,.12,-6)
    for j,w in enumerate((.81,.57)):
        block('Prompt and reply marker',(x-.54,.69-.22*j,.416),(w,.047,.02),slate,.007,-6)
    block('Windows tool gateway',(x+.62,.08,.22),(1.17,1.02,.40),slate,.10,6)
    for i in range(3):block('Tool port',(x+.64,.34-.21*i,.43),(.60,.087,.09),screen,.025,6)
    strip('Typed tool request',[(x-.20,.62,.46),(x+.41,.58,.46),(x+.43,.45,.46)],.024,warm)
    strip('Structured tool response',[(x+.49,-.12,.42),(x+.14,-.12,.42),(x+.11,.28,.42)],.019,aqua)
    render()

if mode in ('case','all'):case()
if mode in ('modes','all'):modes()

