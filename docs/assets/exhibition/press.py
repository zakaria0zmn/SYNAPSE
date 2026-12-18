"""Native Blender primitives for SYNAPSE technical plates; no external assets."""
from pathlib import Path
import bpy
from mathutils import Vector
from math import sin, cos, pi, radians

def _srgb(v):
    return v / 12.92 if v < .04045 else ((v+.055)/1.055)**2.4

def rgb(hexcode):
    return tuple(_srgb(int(hexcode[i:i+2],16)/255) for i in (0,2,4))

def font(linux, windows, mac):
    for p in ("/usr/share/fonts/truetype/"+linux, "C:/Windows/Fonts/"+windows,
              "/System/Library/Fonts/Supplemental/"+mac):
        if Path(p).is_file():
            return bpy.data.fonts.load(p,check_existing=True)
    return bpy.data.fonts["Bfont"]

class Plate:
    def __init__(self,width=1280,height=1350,preview=100,scale=13.0):
        bpy.ops.wm.read_factory_settings(use_empty=True)
        self.scene = bpy.context.scene; s=self.scene
        s.render.engine="CYCLES"
        s.cycles.samples=56 if preview>55 else 28
        s.cycles.use_adaptive_sampling=True
        s.cycles.adaptive_threshold=.055
        s.cycles.use_denoising=False
        s.cycles.max_bounces=3
        s.render.resolution_x=width; s.render.resolution_y=height
        s.render.resolution_percentage=preview
        s.render.image_settings.file_format="PNG"; s.render.image_settings.color_mode="RGB"
        s.render.image_settings.compression=87
        s.render.dither_intensity=0.0
        s.view_settings.view_transform="AgX"
        self.fonts={
          "serif":font("liberation/LiberationSerif-Regular.ttf","georgia.ttf","Georgia.ttf"),
          "sans":font("dejavu/DejaVuSans.ttf","arial.ttf","Arial.ttf"),
          "bold":font("dejavu/DejaVuSans-Bold.ttf","arialbd.ttf","Arial Bold.ttf"),
          "mono":font("dejavu/DejaVuSansMono.ttf","consola.ttf","Courier New.ttf"),
        }
        camera=bpy.data.cameras.new("Orthographic Press Plate")
        co=bpy.data.objects.new(camera.name,camera); s.collection.objects.link(co)
        co.location=(0,0,24); camera.type="ORTHO"; camera.ortho_scale=scale; s.camera=co
        world=bpy.data.worlds.new("Gallery"); world.use_nodes=True
        world.node_tree.nodes["Background"].inputs[0].default_value=(.62,.60,.56,1)
        world.node_tree.nodes["Background"].inputs[1].default_value=.36
        s.world=world
        self.light("Gallery key",(-6,4,10),(-1,0,0),1900,(1,.86,.70),6.5)
        self.light("Small left reflector",(-5,-9,7),(-1,0,0),650,(1,.74,.50),3)
        self.light("Blue window",(6,3,9),(1,0,0),1150,(.73,.87,1),5)
        self.paper=self.em("Warm print stock","e8dfcb",1.55)
        self.ink=self.em("Soot lettering","161918")
        self.subtitle=self.em("Secondary type","3a342d")
        self.rule=self.em("Quiet etched rule","a1937c")
        self.copper_trace=self.em("Request marking","853b1d")
        self.teal_trace=self.em("Result marking","195454")
        self.warn=self.em("Reconciliation marking","793321")
        self.void=self.em("Machined cavity","18171a")
        self.cream=self.em("Ivory knockout","e9e0cc",1.3)
        self.black=self.mat("Ceramic enamel","232527", .60,.31)
        self.metal=self.mat("Glass-beaded alloy","8e9291",.7,.35)
        self.copper=self.mat("Drawn copper","e29655",.75,.30)
        self.teal=self.mat("Petrol ceramic","2e686b",.52,.35)
        self.bed=self.mat("Pressed paper surround","f9edd4",.06,.69)
        self.box("Exhibition paper",(0,0,-.19),(17,16,.32),self.paper,.04)

    def light(self,name,loc,to,warmth,color,size):
        d=bpy.data.lights.new(name,"AREA"); d.energy=warmth; d.shape="DISK"; d.size=size; d.color=color
        o=bpy.data.objects.new(name,d); self.scene.collection.objects.link(o); o.location=loc
        o.rotation_euler=(Vector(to)-o.location).to_track_quat("-Z","Y").to_euler()

    def em(self,name,h,boost=1):
        m=bpy.data.materials.new(name); m.use_nodes=True
        t=m.node_tree
        e=t.nodes.new("ShaderNodeEmission")
        e.inputs[0].default_value=(*(boost*v for v in rgb(h)),1)
        t.links.new(e.outputs[0],t.nodes.get("Material Output").inputs[0])
        return m

    def mat(self,name,h,metal=0,rough=.4):
        m=bpy.data.materials.new(name);m.use_nodes=True
        p=m.node_tree.nodes.get("Principled BSDF")
        p.inputs["Base Color"].default_value=(*rgb(h),1)
        p.inputs["Metallic"].default_value=metal
        p.inputs["Roughness"].default_value=rough
        return m

    def apply(self, o, name, m, bevel):
        o.name=name; o.data.materials.append(m)
        if bevel:
            b=o.modifiers.new("Machined edge","BEVEL"); b.width=bevel;b.segments=3
            w=o.modifiers.new("Face-weighted normals","WEIGHTED_NORMAL");w.keep_sharp=True
        return o

    def box(self,name,at,dims,m,b=.04,angle=0,shear=(0,0)):
        bpy.ops.mesh.primitive_cube_add(size=1,location=at)
        o=bpy.context.object; o.dimensions=dims
        bpy.ops.object.transform_apply(location=False,rotation=False,scale=True)
        a,beta=shear
        if a or beta:
            for v in o.data.vertices:
                v.co.x += a*v.co.z;v.co.y += beta*v.co.z
        o.rotation_euler.z=angle
        return self.apply(o,name,m,b)

    def cyl(self,name,at,r,d,m,b=.018,num=56):
        bpy.ops.mesh.primitive_cylinder_add(vertices=num,radius=r,depth=d,location=at)
        return self.apply(bpy.context.object,name,m,b)

    def line(self,name,points,m,r=.016,z=.03):
        c=bpy.data.curves.new(name,"CURVE");c.dimensions="3D";c.bevel_depth=r;c.bevel_resolution=3;c.use_fill_caps=True
        s=c.splines.new("POLY");s.points.add(len(points)-1)
        for p,v in zip(s.points,points):
            p.co=(*(v if len(v)==3 else (*v,z)),1)
        o=bpy.data.objects.new(name,c);self.scene.collection.objects.link(o);o.data.materials.append(m)
        return o

    def arrow(self, name, pt, heading, m, s=.15,z=.055):
        x,y=pt
        c=cos(heading);t=sin(heading)
        self.line(name,[(x-c*s-t*s*.64,y-t*s+c*s*.64),(x,y),(x-c*s+t*s*.64,y-t*s-c*s*.64)],m,.022,z)

    def rule_at(self,y,x0=-5.80,x1=5.80,m=None):
        self.line("Hairline",( (x0,y),(x1,y)),m or self.rule,.012)

    def t(self,body,x,y,size,m=None,f="sans", align="LEFT",z=.045,angle=0,tracking=1.0):
        c=bpy.data.curves.new(body,"FONT")
        c.body=body; c.size=size; c.font=self.fonts[f];c.align_x=align;c.space_character=tracking
        o=bpy.data.objects.new(body,c);self.scene.collection.objects.link(o);o.data.materials.append(m or self.ink)
        o.location=(x,y,z);o.rotation_euler.z=angle
        return o

    def fastener(self,x,y,z,r=.076,angle=.34):
        self.cyl("Alloy screw",(x,y,z),r,.05,self.copper,.01,32)
        slot=self.box("Flathead drive",(x,y,z+.029),(r*1.48,r*.25,.012),self.void,.001,angle)
        return slot

    def render(self,out):
        self.scene.render.filepath=str(Path(out).resolve())
        bpy.ops.render.render(write_still=True)
