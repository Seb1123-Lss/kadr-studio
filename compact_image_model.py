"""Buduje mniejsze modele etapowe CPU (INT8 wag, obliczenia FP32) z lokalnych wag SDXS."""
import argparse
import json
import os
from pathlib import Path
import sys
import tempfile
from collections import defaultdict

import numpy as np
from prepare_image_model import MODEL_PATH, externalize

def split_network(name, dest):
    import onnx
    from onnx import helper, numpy_helper
    src=MODEL_PATH/(name+".onnx")
    externalize(src)
    compact=src.with_suffix(".external.onnx")
    model=onnx.shape_inference.infer_shapes(onnx.load(str(compact),load_external_data=False))
    g=model.graph
    nodes=list(g.node)
    tensors={t.name:t for t in g.initializer}
    info={v.name:v for v in [*g.input,*g.value_info,*g.output]}
    users=defaultdict(list)
    for i,n in enumerate(nodes):
        for target in n.input:
            users[target].append(i)
    for v in g.output:
        users[v.name].append(len(nodes))
    sizes={t.name:int(dict((x.key,x.value) for x in t.external_data).get("length",len(t.raw_data))) for t in g.initializer}
    spans=[]
    start=size=0
    used=set()
    for i,n in enumerate(nodes):
        needed=set(n.input)&tensors.keys()
        delta=sum(sizes[k] for k in needed-used)
        if size and delta+size>48*1024**2:
            spans.append((start,i))
            start=i; used=set(); size=0
        size+=sum(sizes[k] for k in needed-used)
        used.update(needed)
    spans.append((start,len(nodes)))
    manifest=[]
    with src.open("rb") as data:
        for index,(first,last) in enumerate(spans):
            group=nodes[first:last]
            all_in=list(dict.fromkeys(k for n in group for k in n.input if k))
            produced=list(dict.fromkeys(k for n in group for k in n.output if k))
            local=set(produced)
            inputs=[v for v in all_in if v not in local and v not in tensors]
            outputs=[v for v in produced if users[v] and users[v][-1]>=last]
            init=[]; prefix=[]
            for key in all_in:
                if key not in tensors:
                    continue
                t=tensors[key]
                if not t.external_data:
                    init.append(t); continue
                ext={x.key:x.value for x in t.external_data}
                data.seek(int(ext['offset']))
                raw=data.read(int(ext['length']))
                if t.data_type!=onnx.TensorProto.FLOAT or len(raw)<4096 or not t.dims:
                    rebuilt=onnx.TensorProto(); rebuilt.CopyFrom(t)
                    del rebuilt.external_data[:]; rebuilt.ClearField('data_location'); rebuilt.raw_data=raw
                    init.append(rebuilt); continue
                array=np.frombuffer(raw,dtype='<f4').reshape(t.dims)
                channels=array.reshape(array.shape[0],-1)
                scale=np.maximum(np.max(np.abs(channels),axis=1)/127,np.finfo(np.float32).tiny)
                quant=np.rint(channels/scale[:,None]).clip(-127,127).astype(np.int8).reshape(array.shape)
                init.extend([numpy_helper.from_array(quant,key+".q"),numpy_helper.from_array(scale,key+".scale"),
                             numpy_helper.from_array(np.zeros(scale.shape,dtype=np.int8),key+".zero")])
                prefix.append(helper.make_node("DequantizeLinear",[key+".q",key+".scale",key+".zero"],[key],axis=0))
            graph=helper.make_graph([*prefix,*group],name+str(index),[info[x] for x in inputs],[info[x] for x in outputs],initializer=init)
            part=helper.make_model(graph,opset_imports=model.opset_import)
            part.ir_version=model.ir_version
            filename=f"{name}-{index:02}.onnx"
            onnx.save(part,str(dest/filename))
            manifest.append({"file":filename,"inputs":inputs,"outputs":outputs})
    return {"parts":manifest,"output":g.output[0].name}

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--onnx-tools",default="D:/KadrStudio/tools/onnx-prepare",help="Biblioteka onnx 1.18 do jednorazowego przygotowania.")
    args=parser.parse_args()
    sys.path.insert(0,args.onnx_tools)
    dest=MODEL_PATH/"compact"
    if dest.exists():
        manifest=dest/"manifest.json"
        if manifest.is_file():
            stages=json.loads(manifest.read_text(encoding="utf-8"))
            if all((dest/part["file"]).is_file() for name in ("text_encoder","unet") for part in stages[name]["parts"]):
                print("Etapowy model CPU jest gotowy.")
                return
        raise FileExistsError(f"Niepełny katalog {dest}. Zachowaj go lub wybierz inny KADR_SDXS_DIR.")
    with tempfile.TemporaryDirectory(dir=MODEL_PATH) as staging:
        path=Path(staging)
        meta={}
        for name in ("text_encoder","unet"):
            print("Przygotowanie", name,flush=True)
            meta[name]=split_network(name,path)
        (path/"manifest.json").write_text(json.dumps(meta,ensure_ascii=False),encoding="utf-8")
        path.rename(dest)
    print("Gotowe modele CPU.")
if __name__=="__main__":
    main()
