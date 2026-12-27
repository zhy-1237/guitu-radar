# 归途雷达 · 容器运行（在作品源码目录里构建：本地是 anbu/，提交包里是 作品源码/guitu/）
#   docker build -t guitu-radar .
#   docker run -p 8000:8000 guitu-radar                      离线回放（无需 Key）
#   docker run -p 8000:8000 -v $PWD/config.json:/app/guitu/config.json guitu-radar python -u app.py --lan --port 8000
#                                                            实时调用（挂载自己的 config.json；失败自动退回录制数据）
FROM python:3.11-slim
COPY . /app/guitu/
ENV PYTHONUNBUFFERED=1 PYTHONIOENCODING=utf-8
WORKDIR /app/guitu
EXPOSE 8000
CMD ["python", "-u", "app.py", "--mock", "--lan", "--port", "8000"]
